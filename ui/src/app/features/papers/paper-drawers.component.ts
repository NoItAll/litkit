import { Component, inject, input } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { OwnerBadgeComponent } from '../../shared/owner-badge.component';
import { PapersStore } from './papers.store';

@Component({
  selector: 'lk-paper-drawers',
  standalone: true,
  imports: [FormsModule, OwnerBadgeComponent],
  template: `
    @let sel = source();
    @if (store.drawer() === 'meta') {
      <section class="mgmt-drawer">
        <div class="row between drawer-top">
          <div class="row">
            <strong>Metadata &amp; Content Rename</strong>
            <button
              type="button"
              class="primary sm"
              [disabled]="store.autoNamingId() === String(sel['id'])"
              (click)="store.autoNameSource(sel, store.autoNameInspectMore())"
            >
              @if (store.autoNamingId() === String(sel['id'])) {
                <span class="spinner" aria-hidden="true"></span> Naming…
              } @else {
                Auto-name
              }
            </button>
            <label
              class="check-inline muted"
              title="If page 1 lacks venue/year/DOI, let the agent inspect additional pages and stop early if absent"
            >
              <input
                type="checkbox"
                [checked]="store.autoNameInspectMore()"
                (change)="store.autoNameInspectMore.set($any($event.target).checked)"
              />
              <span>Scan more pages if needed</span>
            </label>
          </div>
          <button type="button" class="ghost sm" (click)="store.drawer.set(null)">Close</button>
        </div>
        <form class="meta-grid" (ngSubmit)="store.saveMetadata(sel)">
          @if (store.metaError()) {
            <div class="alert span-4" role="alert">{{ store.metaError() }}</div>
          }
          <label class="field span-2">
            <span class="label">Title</span>
            <input type="text" [(ngModel)]="store.metaTitle" (ngModelChange)="store.metaError.set('')" name="mTitle" />
          </label>
          <label class="field span-2">
            <span class="label">Authors (;-separated)</span>
            <input type="text" [(ngModel)]="store.metaAuthors" name="mAuthors" placeholder="Smith, A.; Doe, J." />
          </label>
          <label class="field">
            <span class="label">Year (blank to clear)</span>
            <input type="text" [(ngModel)]="store.metaYear" (ngModelChange)="store.metaError.set('')" name="mYear" placeholder="2024" />
          </label>
          <label class="field">
            <span class="label">Venue (standardized)</span>
            <input type="text" [(ngModel)]="store.metaVenue" name="mVenue" placeholder="Journal / Conference" />
            @if (sel['venue_raw']) {
              <span class="muted tiny-hint">Printed: {{ sel['venue_raw'] }}</span>
            }
          </label>
          <label class="field">
            <span class="label">DOI</span>
            <input type="text" [(ngModel)]="store.metaDoi" name="mDoi" placeholder="10.xxxx/..." />
          </label>
          <label class="field">
            <span class="label">Slug</span>
            <input type="text" [(ngModel)]="store.metaSlug" (ngModelChange)="store.metaError.set('')" name="mSlug" class="mono" />
            <span class="muted tiny-hint">Short name used in links and exports</span>
          </label>
          @if (Number(sel['pages'] || 0) > 0) {
            <div class="field span-4">
              <div class="row between">
                <span class="label">Reference page numbering · <span class="muted">{{ store.describePageNumbering(sel) }}</span></span>
                <div class="row">
                  <button
                    type="button"
                    class="ghost sm"
                    (click)="store.setMetaPageAnchor(store.page(), 1)"
                    [title]="'Map current PDF page ' + store.page() + ' to reference page 1'"
                  >
                    Current PDF p. {{ store.page() }} = p. 1
                  </button>
                  @if (store.metaPageOffsetActive) {
                    <button type="button" class="ghost sm" (click)="store.clearMetaPageAnchor()">
                      {{ store.hasPdfPageLabels(sel) ? 'Use PDF labels' : 'Reset to 1–N' }}
                    </button>
                  }
                </div>
              </div>
              <div class="row page-anchor-row">
                <label class="check-inline">
                  <input type="checkbox" [(ngModel)]="store.metaPageOffsetActive" name="mPgOffOn" />
                  <span>Manual override:</span>
                </label>
                <span class="muted">PDF page</span>
                <input
                  type="number"
                  class="page-anchor-in mono"
                  min="1"
                  [max]="Number(sel['pages'] || 1)"
                  [disabled]="!store.metaPageOffsetActive"
                  [(ngModel)]="store.metaPdfAnchor"
                  name="mPdfAnchor"
                  aria-label="Technical PDF page"
                />
                <span class="muted">= Ref page</span>
                <input
                  type="number"
                  class="page-anchor-in mono"
                  min="1"
                  [disabled]="!store.metaPageOffsetActive"
                  [(ngModel)]="store.metaRefAnchor"
                  name="mRefAnchor"
                  aria-label="Reference page number"
                />
              </div>
            </div>
          }
          <div class="row meta-actions span-2">
            <button type="submit" class="primary sm" [disabled]="store.savingMeta()">{{ store.savingMeta() ? 'Saving…' : 'Save' }}</button>
            <button type="button" class="ghost sm" (click)="store.drawer.set(null); store.metaError.set('')">Cancel</button>
          </div>
        </form>
      </section>
    }

    @if (store.drawer() === 'collections') {
      <section class="mgmt-drawer">
        <div class="row between drawer-top">
          <div class="row">
            <strong>Collections</strong>
            <button type="button" class="sm" [disabled]="store.suggestingCols()" (click)="store.suggestCollections(sel)">
              {{ store.suggestingCols() ? 'Suggesting…' : 'Suggest collections' }}
            </button>
          </div>
          <button type="button" class="ghost sm" (click)="store.drawer.set(null)">Close</button>
        </div>

        @if (store.suggestedCols().length > 0) {
          <div class="row suggest-row">
            <span class="muted">Suggested:</span>
            @for (s of store.suggestedCols(); track String(s['name'])) {
              <button
                type="button"
                class="pill"
                [class.active]="store.editColSelection().has(String(s['name']))"
                (click)="store.toggleEditCol(String(s['name']), !store.editColSelection().has(String(s['name'])))"
              >
                + {{ s['name'] }}
              </button>
            }
          </div>
        }

        @if (store.allCollections().length === 0) {
          <p class="muted">No collections exist yet. Create one in the library filter bar.</p>
        } @else {
          <div class="row col-checks">
            @for (c of store.allCollections(); track String(c['id'])) {
              <label class="check-inline">
                <input
                  type="checkbox"
                  [checked]="store.editColSelection().has(String(c['name']))"
                  (change)="store.toggleEditCol(String(c['name']), $any($event.target).checked)"
                />
                <span>{{ c['path'] || c['name'] }}</span>
              </label>
            }
          </div>
        }

        <div class="row drawer-foot">
          <button type="button" class="primary sm" [disabled]="store.savingCols()" (click)="store.saveSourceCollections(sel)">
            {{ store.savingCols() ? 'Saving…' : 'Save' }}
          </button>
          <button type="button" class="ghost sm" (click)="store.drawer.set(null)">Cancel</button>
        </div>
      </section>
    }

    @if (store.drawer() === 'delete') {
      <section class="mgmt-drawer delete-drawer">
        <div class="row between drawer-top">
          <strong>Delete Source</strong>
          <button type="button" class="ghost sm" (click)="store.drawer.set(null)">Cancel</button>
        </div>

        @if (store.deletePlan(); as dp) {
          <p class="del-summary">
            Permanently deletes <strong>{{ sel['slug'] }}</strong>,
            <strong>{{ dp['quotes_count'] }}</strong> quote{{ Number(dp['quotes_count']) === 1 ? '' : 's' }}@if (Number(dp['annotations_count'] || 0) > 0) {, <strong>{{ dp['annotations_count'] }}</strong> annotation{{ Number(dp['annotations_count']) === 1 ? '' : 's' }}}@if (Number(dp['chats_count'] || 0) > 0) {, <strong>{{ dp['chats_count'] }}</strong> chat{{ Number(dp['chats_count']) === 1 ? '' : 's' }}}@if (Number(dp['code_assignments_count'] || 0) > 0) {, <strong>{{ dp['code_assignments_count'] }}</strong> coding{{ Number(dp['code_assignments_count']) === 1 ? '' : 's' }}}.
            Human-owned items preserved by default: <strong>{{ dp['human_owned_items'] }}</strong>.
          </p>

          @if (store.deleteDirectItems(dp).length > 0) {
            <div class="del-items">
              @for (it of store.deleteDirectItems(dp); track String(it['id'])) {
                <label class="del-item-row">
                  <input
                    type="checkbox"
                    [checked]="store.deleteCheckedIds().has(String(it['id']))"
                    (change)="store.toggleDeleteItem(String(it['id']), $any($event.target).checked)"
                  />
                  <lk-owner-badge [owner]="String(it['owner'] || 'agent')" />
                  <span class="mono muted">{{ it['kind'] }}</span>
                  <span class="del-stmt">{{ it['statement'] }}</span>
                  @if (Number(it['other_sources_count'] || 0) > 0) {
                    <span class="muted tiny-hint">(+{{ it['other_sources_count'] }} other)</span>
                  }
                </label>
              }
            </div>
          }

          <div class="row drawer-foot">
            <button type="button" class="danger sm" [disabled]="store.deleting()" (click)="store.confirmDeleteSource(sel)">
              {{ store.deleting() ? 'Deleting…' : 'Confirm Delete' }}
            </button>
            <button type="button" class="ghost sm" (click)="store.drawer.set(null)">Cancel</button>
          </div>
        } @else if (store.deletePlanError()) {
          <div class="alert">{{ store.deletePlanError() }}</div>
          <div class="row drawer-foot">
            <button type="button" class="sm" (click)="store.retryDeletePlan(sel)">Retry</button>
            <button type="button" class="ghost sm" (click)="store.drawer.set(null)">Cancel</button>
          </div>
        } @else {
          <p class="muted">Calculating delete impact…</p>
        }
      </section>
    }
  `,
  styles: [`
    .mgmt-drawer { flex: 0 0 auto; padding: 0.8rem 1rem; background: var(--surface-2); border-bottom: 1px solid var(--border); }
    .delete-drawer { background: var(--danger-bg); border-bottom-color: var(--danger); }
    .drawer-top { margin-bottom: 0.6rem; }
    .drawer-foot { margin-top: 0.65rem; }
    .meta-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 0.55rem 0.75rem; }
    .span-2 { grid-column: span 2; }
    .span-4 { grid-column: 1 / -1; }
    .meta-actions { align-items: flex-end; }
    .page-anchor-row { gap: 0.45rem; flex-wrap: wrap; align-items: center; }
    .page-anchor-in { width: 68px; min-height: 28px; padding: 0 0.4rem; text-align: center; font-size: 0.82rem; }
    .suggest-row { margin-bottom: 0.55rem; gap: 0.35rem; }
    .col-checks { gap: 0.75rem; }
    .del-summary { margin: 0 0 0.55rem; font-size: 0.86rem; }
    .del-items {
      max-height: 150px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 0.35rem;
      padding: 0.5rem 0.65rem;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
    }
    .del-item-row { display: flex; align-items: center; gap: 0.45rem; font-size: 0.83rem; cursor: pointer; }
    .del-stmt { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .tiny-hint { font-size: 0.75rem; }
    .spinner {
      display: inline-block;
      width: 11px;
      height: 11px;
      border: 1.5px solid var(--border-strong);
      border-top-color: var(--accent);
      border-radius: 50%;
      animation: lk-spin 0.7s linear infinite;
    }
    @keyframes lk-spin { to { transform: rotate(360deg); } }
    @media (max-width: 960px) {
      .meta-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }
  `],
})
export class PaperDrawersComponent {
  readonly store = inject(PapersStore);
  readonly source = input.required<Record<string, unknown>>();
  readonly String = String;
  readonly Number = Number;
}

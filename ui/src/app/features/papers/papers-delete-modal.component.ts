import { Component, inject } from '@angular/core';
import { FocusTrapDirective } from '../../core/focus-trap';
import { OwnerBadgeComponent } from '../../shared/owner-badge.component';
import { PapersStore } from './papers.store';

@Component({
  selector: 'lk-papers-delete-modal',
  standalone: true,
  imports: [FocusTrapDirective, OwnerBadgeComponent],
  template: `
    @if (store.deleteModalSources().length > 0) {
      <div class="modal-backdrop" (click)="store.closeDeleteModal()">
        <section
          class="modal-card delete-modal-card"
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-papers-title"
          tabindex="-1"
          lkFocusTrap
          [trapEscape]="true"
          (escapeClose)="store.closeDeleteModal()"
          (click)="$event.stopPropagation()"
        >
          <header class="row between modal-head delete-modal-head">
            <h2 id="delete-papers-title">
              {{ store.deleteModalSources().length === 1 ? 'Delete Source' : 'Delete ' + store.deleteModalSources().length + ' Sources' }}
            </h2>
            <button
              type="button"
              class="ghost sm"
              [disabled]="store.deleting()"
              (click)="store.closeDeleteModal()"
              aria-label="Close delete dialog"
            >✕</button>
          </header>

          <div class="modal-body delete-modal-body">
            <div class="del-target-list">
              @for (s of store.deleteModalSources(); track String(s['id'])) {
                <div class="del-target-row">
                  <strong class="del-target-title">{{ s['title'] }}</strong>
                  <span class="mono muted">{{ s['slug'] }}</span>
                </div>
              }
            </div>

            @if (store.deleteModalLoading()) {
              <p class="muted row"><span class="spinner" aria-hidden="true"></span> Calculating delete impact…</p>
            } @else if (store.deleteModalError()) {
              <div class="alert">{{ store.deleteModalError() }}</div>
            } @else {
              <p class="del-summary">
                Permanently deletes the source file(s),
                <strong>{{ store.deleteModalStats().quotes }}</strong> quote{{ store.deleteModalStats().quotes === 1 ? '' : 's' }}@if (store.deleteModalStats().annotations > 0) {, <strong>{{ store.deleteModalStats().annotations }}</strong> annotation{{ store.deleteModalStats().annotations === 1 ? '' : 's' }}}@if (store.deleteModalStats().chats > 0) {, <strong>{{ store.deleteModalStats().chats }}</strong> chat{{ store.deleteModalStats().chats === 1 ? '' : 's' }}}@if (store.deleteModalStats().codings > 0) {, <strong>{{ store.deleteModalStats().codings }}</strong> coding{{ store.deleteModalStats().codings === 1 ? '' : 's' }}}.
                @if (store.deleteModalStats().humanItems > 0) {
                  Human-owned items preserved by default: <strong>{{ store.deleteModalStats().humanItems }}</strong>.
                }
              </p>

              @if (store.deleteModalItems().length > 0) {
                <div class="row between del-items-head">
                  <span class="label">Dependent knowledge items ({{ store.deleteModalItems().length }})</span>
                  <div class="row">
                    <button type="button" class="ghost sm" (click)="store.setDeleteModalPreset('ai')">AI only</button>
                    <button type="button" class="ghost sm" (click)="store.setDeleteModalPreset('all')">Select all</button>
                    <button type="button" class="ghost sm" (click)="store.setDeleteModalPreset('none')">Keep all</button>
                  </div>
                </div>
                <div class="del-items">
                  @for (entry of store.deleteModalItems(); track entry.itemId) {
                    <label class="del-item-row">
                      <input
                        type="checkbox"
                        [checked]="store.deleteModalCheckedIds().has(entry.itemId)"
                        (change)="store.toggleDeleteModalItem(entry.itemId, $any($event.target).checked)"
                      />
                      <lk-owner-badge [owner]="entry.owner" />
                      <span class="mono muted">{{ entry.kind }}</span>
                      @if (store.deleteModalSources().length > 1) {
                        <span class="chip">{{ entry.sourceSlugs.join(', ') }}</span>
                      }
                      <span class="del-stmt" [title]="entry.statement">{{ entry.statement }}</span>
                      @if (entry.otherSourcesCount > 0) {
                        <span class="muted tiny-hint">(+{{ entry.otherSourcesCount }} other)</span>
                      }
                    </label>
                  }
                </div>
              }
            }
          </div>

          <footer class="row between modal-foot">
            <span class="muted tiny-hint">This cannot be undone.</span>
            <div class="row">
              <button type="button" class="ghost sm" [disabled]="store.deleting()" (click)="store.closeDeleteModal()">Cancel</button>
              <button
                type="button"
                class="danger sm"
                [disabled]="store.deleting() || store.deleteModalLoading() || Boolean(store.deleteModalError())"
                (click)="store.confirmDeleteModal()"
              >
                {{ store.deleting() ? 'Deleting…' : (store.deleteModalSources().length === 1 ? 'Delete Source' : 'Delete ' + store.deleteModalSources().length + ' Sources') }}
              </button>
            </div>
          </footer>
        </section>
      </div>
    }
  `,
  styles: [`
    .delete-modal-card { width: min(560px, 100%); }
    .delete-modal-head { background: var(--danger-bg); }
    .delete-modal-head h2 { margin: 0; color: var(--danger-fg); font-size: 1rem; }
    .delete-modal-body { display: flex; flex-direction: column; gap: 0.7rem; }
    .del-target-list {
      max-height: 140px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 0.35rem;
      padding: 0.55rem 0.7rem;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
    }
    .del-target-row { display: flex; align-items: baseline; justify-content: space-between; gap: 0.6rem; font-size: 0.85rem; }
    .del-target-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .del-summary { margin: 0; font-size: 0.86rem; }
    .del-items-head { align-items: center; }
    .del-items {
      max-height: 220px;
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
  `],
})
export class PapersDeleteModalComponent {
  readonly store = inject(PapersStore);
  readonly String = String;
  readonly Boolean = Boolean;
}

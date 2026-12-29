import { Component, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import { PapersStore } from './papers.store';

@Component({
  selector: 'lk-papers-inbox-card',
  standalone: true,
  imports: [RouterLink],
  template: `
    @if (store.inbox().length > 0) {
      <section class="card inbox-card">
        <div class="row between inbox-head">
          <div class="row">
            <h2>Inbox ({{ store.inbox().length }} waiting)</h2>
            @if (store.autoNamingActive()) {
              <span class="row upload-busy tiny-hint">
                <span class="spinner sm-spin" aria-hidden="true"></span>
                <span>Auto-naming running in background…</span>
                <a routerLink="/desk" class="note-open-link">View Desk →</a>
              </span>
            }
          </div>
          <div class="row">
            <button
              type="button"
              class="sm"
              [disabled]="store.inboxBusy() || store.autoNamingActive()"
              (click)="store.runInbox(false)"
            >
              {{ store.autoNamingActive() ? 'Auto-naming…' : 'Auto-name all (/inbox)' }}
            </button>
            <button type="button" class="sm" [disabled]="store.inboxBusy()" (click)="store.runInbox(true)">
              {{ store.inboxBusy() ? 'Filing…' : 'File all by filename' }}
            </button>
          </div>
        </div>

        <div class="inbox-list">
          @for (item of store.inbox(); track String(item['inbox_id'])) {
            <div class="inbox-row">
              <div class="row between inbox-row-top">
                <div class="row grow">
                  <span class="mono inbox-file">{{ item['filename'] }}</span>
                  <span class="chip">{{ item['kind'] || 'paper' }}</span>
                  @if (item['page1_excerpt']) {
                    <button
                      type="button"
                      class="ghost sm"
                      (click)="store.toggleInboxPreview(String(item['inbox_id']))"
                    >
                      {{ store.expandedInboxId() === String(item['inbox_id']) ? 'Hide preview' : 'Page 1 preview' }}
                    </button>
                  }
                </div>
                <div class="row">
                  <button
                    type="button"
                    class="primary sm"
                    [disabled]="store.inboxRowBusy() === String(item['inbox_id'])"
                    (click)="store.fileInboxItem(item)"
                  >
                    {{ store.inboxRowBusy() === String(item['inbox_id']) ? 'Filing…' : 'File' }}
                  </button>
                  <button
                    type="button"
                    class="ghost sm"
                    [disabled]="store.inboxRowBusy() === String(item['inbox_id'])"
                    (click)="store.removeInboxItem(String(item['inbox_id']))"
                  >
                    Remove
                  </button>
                </div>
              </div>

              <div class="row inbox-fields">
                <input
                  type="text"
                  class="grow inbox-in"
                  [value]="store.inboxDraft(item).title"
                  (input)="store.updateInboxDraft(item, 'title', $any($event.target).value)"
                  placeholder="Title"
                  aria-label="Inbox title"
                />
                <input
                  type="text"
                  class="year-in inbox-in"
                  [value]="store.inboxDraft(item).year"
                  (input)="store.updateInboxDraft(item, 'year', $any($event.target).value)"
                  placeholder="Year"
                  aria-label="Inbox year"
                />
                <input
                  type="text"
                  class="slug-in inbox-in mono"
                  [value]="store.inboxDraft(item).slug"
                  (input)="store.updateInboxDraft(item, 'slug', $any($event.target).value)"
                  placeholder="slug (auto)"
                  aria-label="Inbox slug"
                />
              </div>

              @if (store.expandedInboxId() === String(item['inbox_id'])) {
                <pre class="inbox-preview">{{ item['page1_excerpt'] }}</pre>
              }
            </div>
          }
        </div>
      </section>
    }
  `,
  styles: [`
    .inbox-card { border-left: 3px solid var(--accent); }
    .inbox-head { margin-bottom: 0.75rem; }
    .inbox-head h2 { margin: 0; }
    .inbox-list { display: flex; flex-direction: column; }
    .inbox-row { padding: 0.65rem 0; border-top: 1px solid var(--border); display: flex; flex-direction: column; gap: 0.45rem; }
    .inbox-row:first-child { border-top: 0; padding-top: 0; }
    .inbox-file { font-weight: 600; font-size: 0.82rem; }
    .inbox-fields { gap: 0.45rem; }
    .inbox-in { min-height: 30px; font-size: 0.82rem; }
    .year-in { max-width: 82px; }
    .slug-in { max-width: 180px; }
    .inbox-preview {
      margin: 0.15rem 0 0;
      padding: 0.55rem 0.7rem;
      max-height: 160px;
      overflow-y: auto;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      font-family: var(--font-mono);
      font-size: 0.76rem;
      white-space: pre-wrap;
    }
    .upload-busy { font-size: 0.84rem; color: var(--accent); font-weight: 550; }
    .tiny-hint { font-size: 0.75rem; }
    .note-open-link { font-size: 0.77rem; font-weight: 550; white-space: nowrap; }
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
export class PapersInboxCardComponent {
  readonly store = inject(PapersStore);
  readonly String = String;
}

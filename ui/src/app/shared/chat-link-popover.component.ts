import { Component, input, output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { ReferenceSuggestion } from '../core/reference-suggest';

export interface ChatLinkKindOption {
  key: string;
  label: string;
}

@Component({
  selector: 'lk-chat-link-popover',
  standalone: true,
  imports: [FormsModule],
  template: `
    <div class="link-popover" role="dialog" aria-label="Link workspace items" (click)="$event.stopPropagation()">
      <div class="link-pop-head">
        <input
          type="search"
          [ngModel]="query()"
          (ngModelChange)="queryChange.emit($event)"
          name="chatLinkQ"
          placeholder="Link source, finding, synthesis, review, note, collection…"
          class="link-search"
        />
        <button type="button" class="ghost sm" (click)="close.emit()" aria-label="Close">×</button>
      </div>
      <div class="link-kind-row" role="group" aria-label="Filter linkable kind">
        @for (k of linkKinds(); track k.key) {
          <button
            type="button"
            class="pill tiny-pill"
            [class.active]="kindFilter() === k.key"
            (click)="kindFilterChange.emit(k.key)"
          >
            {{ k.label }}
          </button>
        }
      </div>
      <div class="link-results">
        @if (loading()) {
          <div class="link-empty muted">Searching…</div>
        } @else if (suggestions().length === 0) {
          <div class="link-empty muted">No matching items.</div>
        } @else {
          @for (item of suggestions(); track item.target) {
            <button
              type="button"
              class="link-opt"
              [class.selected]="linkedRefs().includes(item.target)"
              (click)="toggleRef.emit(item)"
            >
              <span class="link-check">{{ linkedRefs().includes(item.target) ? '✓' : '+' }}</span>
              <span class="link-badge">{{ item.badge }}</span>
              <span class="link-main">
                <span class="link-lbl">{{ item.label }}</span>
                @if (item.subtitle) {
                  <span class="link-sub muted">{{ item.subtitle }}</span>
                }
              </span>
            </button>
          }
        }
      </div>
    </div>
  `,
  styles: [`
    .link-popover {
      position: absolute;
      left: 0.75rem;
      right: 0.75rem;
      bottom: calc(100% + 4px);
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      box-shadow: var(--shadow-md);
      padding: 0.5rem;
      z-index: 45;
      display: flex;
      flex-direction: column;
      gap: 0.4rem;
      max-height: 320px;
    }
    .link-pop-head { display: flex; align-items: center; gap: 0.35rem; }
    .link-search { flex: 1 1 auto; min-height: 29px; font-size: 0.82rem; }
    .link-kind-row { display: flex; flex-wrap: wrap; gap: 0.25rem; }
    .link-results {
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 2px;
      max-height: 210px;
    }
    .link-empty { padding: 0.75rem; text-align: center; font-size: 0.8rem; }
    .link-opt {
      display: grid;
      grid-template-columns: 16px auto minmax(0, 1fr);
      align-items: baseline;
      gap: 0.45rem;
      width: 100%;
      min-height: 30px;
      padding: 0.32rem 0.45rem;
      border: 0;
      border-radius: var(--radius-sm);
      background: transparent;
      text-align: left;
      font-size: 0.8rem;
    }
    .link-opt:hover { background: var(--hover); }
    .link-opt.selected { background: var(--accent-soft); }
    .link-check { font-weight: 700; color: var(--accent); text-align: center; }
    .link-badge {
      font-size: 0.68rem;
      font-weight: 650;
      text-transform: uppercase;
      letter-spacing: 0.02em;
      padding: 0.05rem 0.35rem;
      border-radius: 4px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      color: var(--muted);
    }
    .link-main { display: flex; flex-direction: column; min-width: 0; }
    .link-lbl { font-weight: 540; color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .link-sub { font-size: 0.72rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  `],
})
export class ChatLinkPopoverComponent {
  readonly query = input<string>('');
  readonly kindFilter = input<string>('');
  readonly linkKinds = input<ReadonlyArray<ChatLinkKindOption>>([]);
  readonly loading = input<boolean>(false);
  readonly suggestions = input<ReferenceSuggestion[]>([]);
  readonly linkedRefs = input<string[]>([]);

  readonly queryChange = output<string>();
  readonly kindFilterChange = output<string>();
  readonly toggleRef = output<ReferenceSuggestion>();
  readonly close = output<void>();
}

import { Component, input, output } from '@angular/core';

export interface SubtabItem {
  id: string;
  label: string;
  count?: number;
  title?: string;
  empty?: boolean;
}

@Component({
  selector: 'lk-subtab-bar',
  standalone: true,
  template: `
    <div class="subtab-bar" role="tablist" [attr.aria-label]="ariaLabel()">
      @for (t of tabs(); track t.id) {
        <button
          type="button"
          role="tab"
          class="pill tiny-pill"
          [class.active]="activeId() === t.id"
          [class.subtab-empty]="!!t.empty && activeId() !== t.id"
          [attr.aria-selected]="activeId() === t.id"
          [attr.title]="t.title || null"
          (click)="activeIdChange.emit(t.id)"
        >
          <span>{{ t.label }}</span>
          @if (t.count !== undefined && t.count > 0) {
            <span class="subtab-cnt">({{ t.count }})</span>
          }
        </button>
      }
    </div>
  `,
  styles: [`
    :host { display: block; min-width: 0; }
    .subtab-bar {
      display: flex;
      flex-wrap: wrap;
      gap: 0.28rem;
      align-items: center;
    }
    .subtab-empty {
      opacity: 0.72;
    }
    .subtab-empty:hover:not(:disabled) {
      opacity: 1;
    }
    .subtab-cnt {
      font-variant-numeric: tabular-nums;
      opacity: 0.85;
    }
  `],
})
export class SubtabBarComponent {
  readonly tabs = input<readonly SubtabItem[]>([]);
  readonly activeId = input<string>('');
  readonly ariaLabel = input<string>('Subtabs');
  readonly activeIdChange = output<string>();
}

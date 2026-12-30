import { Component, input, output } from '@angular/core';

export interface FilterPillOption {
  key: string;
  label: string;
  count?: number;
}

@Component({
  selector: 'lk-filter-pills',
  standalone: true,
  template: `
    <div class="row filter-pills" role="group" [attr.aria-label]="ariaLabel()">
      @if (label()) {
        <span class="muted filter-pills-lbl">{{ label() }}</span>
      }
      @for (opt of options(); track opt.key) {
        <button
          type="button"
          class="pill"
          [class.active]="active() === opt.key"
          [attr.aria-pressed]="active() === opt.key"
          (click)="activeChange.emit(opt.key)"
        >
          {{ opt.label }}@if (opt.count !== undefined) { ({{ opt.count }})}
        </button>
      }
    </div>
  `,
  styles: [`
    :host { display: block; }
    .filter-pills { gap: 0.35rem; flex-wrap: wrap; align-items: center; }
    .filter-pills-lbl { font-size: 0.8rem; font-weight: 550; margin-right: 0.15rem; }
  `],
})
export class FilterPillsComponent {
  readonly options = input<readonly FilterPillOption[]>([]);
  readonly active = input<string>('all');
  readonly ariaLabel = input<string>('Filter');
  readonly label = input<string>('');
  readonly activeChange = output<string>();
}

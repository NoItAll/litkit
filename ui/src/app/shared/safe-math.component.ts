import { Component, ElementRef, effect, input, signal, viewChild } from '@angular/core';
import { compileMathToDom } from '../core/math-renderer';

@Component({
  selector: 'lk-safe-math',
  standalone: true,
  template: `
    @if (error()) {
      <span class="math-err mono" [title]="error() || ''">
        {{ tex() }}
        <span class="math-err-badge">TeX error</span>
      </span>
    } @else {
      <span #host class="math-host" [class.math-display]="display()"></span>
    }
  `,
  styles: [`
    :host { display: inline; }
    .math-host { display: inline-block; vertical-align: baseline; }
    .math-host.math-display {
      display: block;
      margin: 0.75rem 0;
      padding: 0.55rem 0.75rem;
      overflow-x: auto;
      text-align: center;
      border-radius: var(--radius-sm);
      background: var(--surface-2);
      border: 1px solid var(--border);
    }
    .math-err {
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      padding: 0.08rem 0.4rem;
      border-radius: var(--radius-sm);
      background: var(--danger-bg);
      color: var(--danger-fg);
      border: 1px solid var(--danger);
      font-size: 0.84em;
    }
    .math-err-badge {
      font-size: 0.7rem;
      font-weight: 600;
      text-transform: uppercase;
      opacity: 0.85;
    }
  `],
})
export class SafeMathComponent {
  readonly tex = input<string>('');
  readonly display = input<boolean>(false);
  readonly error = signal<string | null>(null);
  private readonly host = viewChild<ElementRef<HTMLElement>>('host');

  constructor() {
    effect(() => {
      const expr = this.tex();
      const disp = this.display();
      const res = compileMathToDom(expr, disp);
      this.error.set(res.error);
      const el = this.host()?.nativeElement;
      if (!el) return;
      el.replaceChildren();
      if (res.node) {
        el.appendChild(res.node);
      }
    });
  }
}

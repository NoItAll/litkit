import { Component, input } from '@angular/core';

const GLYPHS: Record<string, string> = {
  unchecked: '○',
  objection: '⚠',
  checked: '✓',
  rejected: '✗',
  expired: '↻',
};

@Component({
  selector: 'lk-check-badge',
  standalone: true,
  template: `
    @if (ungrounded() && state() === 'checked' && !retracted()) {
      <span class="mk ungrounded-pill" data-state="ungrounded" title="Your claim with no linked passage or supporting claim yet">○ Yours (no passage)</span>
    } @else {
      <span class="mk" [attr.data-state]="state()">{{ glyph() }} {{ state() }}</span>
    }
    @if (retracted()) {
      <span class="mk retracted-pill">retracted</span>
    }
  `,
  styles: [`
    :host {
      display: inline-flex;
      align-items: center;
      gap: 0.25rem;
      flex-wrap: nowrap;
      white-space: nowrap;
    }
    .mk {
      display: inline-flex;
      align-items: center;
      gap: 0.2rem;
      font-size: 0.74rem;
      font-weight: 550;
      padding: 0.1rem 0.46rem;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--surface-2);
      color: var(--muted);
      line-height: 1.3;
      white-space: nowrap;
    }
    .mk[data-state='checked'] { background: var(--ok-bg); color: var(--ok-fg); border-color: transparent; }
    .mk[data-state='objection'] { background: var(--warn-bg); color: var(--warn-fg); border-color: transparent; }
    .mk[data-state='rejected'] { background: var(--danger-bg); color: var(--danger-fg); border-color: transparent; }
    .mk[data-state='expired'] { background: var(--stale-bg); color: var(--stale-fg); border-color: transparent; }
    .ungrounded-pill {
      background: var(--surface-2);
      color: var(--muted);
      border-color: var(--border-strong);
    }
    .retracted-pill {
      background: var(--surface-2);
      color: var(--danger-fg);
      border-color: var(--danger);
    }
  `],
})
export class CheckBadgeComponent {
  readonly state = input<string>('unchecked');
  readonly retracted = input<boolean>(false);
  /** True when a human-authored non-question claim has neither quotes nor supporting claims yet. */
  readonly ungrounded = input<boolean>(false);

  glyph(): string {
    return GLYPHS[this.state()] ?? '○';
  }
}

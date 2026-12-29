import { Component, input } from '@angular/core';

@Component({
  selector: 'lk-owner-badge',
  standalone: true,
  template: `
    <span class="badge" [class.human]="owner() === 'human'" [class.ai]="owner() !== 'human'" [title]="auditTip()">
      {{ owner() === 'human' ? 'Yours' : 'AI' }}
    </span>
    @if (showAudit() && owner() === 'human' && originActor() === 'agent') {
      <span class="audit muted">
        (origin: {{ originModel() || 'agent' }}@if (approvedAt()) { · approved {{ approvedAt() }}})
      </span>
    }
  `,
  styles: [`
    .badge {
      display: inline-flex;
      align-items: center;
      font-size: 0.72rem;
      font-weight: 600;
      letter-spacing: 0.01em;
      padding: 0.1rem 0.45rem;
      border-radius: 999px;
      line-height: 1.3;
    }
    .human { background: var(--human-bg); color: var(--human-fg); }
    .ai { background: var(--ai-bg); color: var(--ai-fg); }
    .audit { font-size: 0.76rem; margin-left: 0.35rem; }
  `],
})
export class OwnerBadgeComponent {
  readonly owner = input.required<string>();
  readonly originActor = input<string | null>(null);
  readonly originModel = input<string | null>(null);
  readonly approvedAt = input<string | null>(null);
  readonly showAudit = input<boolean>(false);

  auditTip(): string {
    if (this.owner() === 'human' && this.originActor() === 'agent') {
      return `Human-owned (originally created by ${this.originModel() || 'agent'}${this.approvedAt() ? `, approved ${this.approvedAt()}` : ''})`;
    }
    return this.owner() === 'human' ? 'Human-authored' : `AI-created (${this.originModel() || 'agent'})`;
  }
}

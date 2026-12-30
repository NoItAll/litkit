import { Component, computed, input, output } from '@angular/core';

let nextCollapsibleCardId = 0;

@Component({
  selector: 'lk-collapsible-card',
  standalone: true,
  template: `
    <section
      class="card"
      [class.collapsed]="collapsed()"
      [attr.aria-label]="ariaLabel() || heading()"
    >
      <div class="row between section-head">
        <h2 class="section-title">
          <button
            type="button"
            class="section-toggle"
            [attr.aria-expanded]="!collapsed()"
            [attr.aria-controls]="resolvedBodyId()"
            (click)="collapsedChange.emit(!collapsed())"
          >
            <span class="chev" aria-hidden="true">{{ collapsed() ? '▸' : '▾' }}</span>
            <span class="section-heading">{{ heading() }}</span>
            @if (badgeText()) {
              <span class="chip mono section-badge">{{ badgeText() }}</span>
            }
          </button>
        </h2>
        <div class="row section-actions"><ng-content select="[card-actions]" /></div>
      </div>
      @if (!collapsed()) {
        <div [id]="resolvedBodyId()" class="section-body">
          <ng-content />
        </div>
      }
    </section>
  `,
  styles: [`
    :host { display: block; }
    .section-head { margin-bottom: 0.75rem; gap: 0.5rem 0.75rem; align-items: center; }
    .card.collapsed .section-head { margin-bottom: 0; }
    .section-title {
      margin: 0;
      font-size: 1.05rem;
      font-weight: 600;
      letter-spacing: -0.01em;
      line-height: 1.3;
      flex: 1 1 auto;
      min-width: 0;
    }
    .section-toggle {
      display: inline-flex;
      align-items: center;
      gap: 0.45rem;
      max-width: 100%;
      min-height: 28px;
      margin: -0.2rem -0.35rem;
      padding: 0.2rem 0.35rem;
      border: 0;
      border-radius: var(--radius-sm);
      background: transparent;
      color: var(--text);
      font: inherit;
      letter-spacing: inherit;
      text-align: left;
      white-space: normal;
      cursor: pointer;
    }
    .section-toggle:hover:not(:disabled) {
      background: var(--hover);
      border-color: transparent;
      color: var(--text);
    }
    .section-toggle:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }
    .chev {
      display: inline-block;
      width: 0.85rem;
      flex: 0 0 auto;
      color: var(--muted);
      font-size: 0.82rem;
      line-height: 1;
      text-align: center;
    }
    .section-toggle:hover .chev { color: var(--text); }
    .section-heading { min-width: 0; overflow-wrap: break-word; }
    .section-badge { flex: 0 0 auto; }
    .section-actions { flex: 0 1 auto; max-width: 100%; margin-left: auto; }
    .section-actions:empty { display: none; }
    .section-body { min-width: 0; }
  `],
})
export class CollapsibleCardComponent {
  readonly heading = input.required<string>();
  readonly ariaLabel = input<string>('');
  readonly badge = input<string | number>('');
  readonly collapsed = input<boolean>(false);
  readonly bodyId = input<string>('');

  readonly collapsedChange = output<boolean>();

  private readonly fallbackBodyId = `collapsible-card-body-${++nextCollapsibleCardId}`;
  readonly resolvedBodyId = computed(() => this.bodyId().trim() || this.fallbackBodyId);
  readonly badgeText = computed(() => {
    const val = this.badge();
    if (val === '' || val === null || val === undefined) return '';
    return String(val);
  });
}

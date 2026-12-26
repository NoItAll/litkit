import { Component, input, output } from '@angular/core';
import { FocusTrapDirective } from '../../core/focus-trap';
import { PendingBatchConfirm } from './review-helpers';
import { REVIEWS_SHARED_STYLES } from './reviews-shared.styles';

@Component({
  selector: 'lk-batch-confirm-modal',
  standalone: true,
  imports: [FocusTrapDirective],
  template: `
    @let dlg = dialog();
    <div class="confirm-backdrop" (click)="cancel.emit()">
      <section
        class="card confirm-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="batch-confirm-title"
        lkFocusTrap
        [trapEscape]="true"
        (escapeClose)="cancel.emit()"
        tabindex="-1"
        (click)="$event.stopPropagation()"
      >
        <div class="row between mb-xs">
          <h2 id="batch-confirm-title" class="confirm-title">{{ dlg.title }}</h2>
          <button
            type="button"
            class="ghost sm icon-close-btn"
            aria-label="Close confirmation dialog"
            (click)="cancel.emit()"
          >✕</button>
        </div>
        <p class="prose-sm mb-sm">{{ dlg.summary }}</p>
        <div class="confirm-meta mb-sm">
          <span class="label">Model</span>
          <span class="mono">{{ dlg.modelLabel }}</span>
        </div>
        <ul class="clean-list muted sub-meta mb-sm">
          @for (note of dlg.notes; track $index) {
            <li>{{ note }}</li>
          }
        </ul>
        <div class="row end">
          <button type="button" class="ghost" data-autofocus (click)="cancel.emit()">Cancel</button>
          <button
            type="button"
            class="primary"
            [disabled]="launching() || (dlg.kind === 'screen_abstracts' && screeningReview())"
            (click)="confirm.emit()"
          >
            {{ dlg.confirmLabel }}
          </button>
        </div>
      </section>
    </div>
  `,
  styles: [
    REVIEWS_SHARED_STYLES,
    `
      :host { display: block; }
      .confirm-backdrop {
        position: fixed;
        inset: 0;
        z-index: 90;
        background: var(--backdrop);
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 1rem;
      }
      .confirm-modal {
        width: min(480px, 100%);
        margin: 0;
        box-shadow: var(--shadow-md);
      }
      .confirm-title { margin: 0; font-size: 1.05rem; }
      .confirm-meta {
        display: flex;
        align-items: baseline;
        gap: 0.5rem;
        padding: 0.45rem 0.65rem;
        border: 1px solid var(--border);
        border-radius: var(--radius-sm);
        background: var(--surface-2);
        font-size: 0.82rem;
      }
    `,
  ],
})
export class BatchConfirmModalComponent {
  readonly dialog = input.required<PendingBatchConfirm>();
  readonly launching = input(false);
  readonly screeningReview = input(false);

  readonly confirm = output<void>();
  readonly cancel = output<void>();
}

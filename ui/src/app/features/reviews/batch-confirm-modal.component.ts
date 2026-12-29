import { Component, inject, input, linkedSignal, output } from '@angular/core';
import { FocusTrapDirective } from '../../core/focus-trap';
import { WorkspaceStateService } from '../../core/workspace-state.service';
import { ModelPickerComponent } from '../../shared/model-picker.component';
import { PendingBatchConfirm } from './review-helpers';
import { REVIEWS_SHARED_STYLES } from './reviews-shared.styles';

@Component({
  selector: 'lk-batch-confirm-modal',
  standalone: true,
  imports: [FocusTrapDirective, ModelPickerComponent],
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
          <label class="confirm-model-row">
            <span class="label">Model</span>
            @if (dlg.kind === 'screen_abstracts' && !ws.online()) {
              <span class="mono">{{ dlg.modelLabel }}</span>
            } @else {
              <lk-model-picker
                [model]="selectedModel()"
                [placeholder]="dlg.modelPlaceholder"
                ariaLabel="Model for batch action"
                [disabled]="launching() || (dlg.kind === 'screen_abstracts' && screeningReview())"
                (modelChange)="onModelChange($event)"
              />
            }
          </label>
          @if (isSelectedModelUnavailable()) {
            <p class="unavailable-hint" role="alert">
              <span class="unavailable-badge">(unavailable)</span>
              Model <code class="mono">{{ selectedModel() }}</code> is not in OpenCode’s available models list.
            </p>
          }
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
            (click)="confirm.emit(selectedModel())"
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
        flex-direction: column;
        gap: 0.35rem;
        padding: 0.45rem 0.65rem;
        border: 1px solid var(--border);
        border-radius: var(--radius-sm);
        background: var(--surface-2);
        font-size: 0.82rem;
      }
      .confirm-model-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 0.6rem;
        flex-wrap: wrap;
      }
      .unavailable-hint {
        margin: 0;
        font-size: 0.78rem;
        color: var(--warn-fg);
      }
      .unavailable-badge {
        font-weight: 600;
        margin-right: 0.25rem;
      }
    `,
  ],
})
export class BatchConfirmModalComponent {
  readonly ws = inject(WorkspaceStateService);

  readonly dialog = input.required<PendingBatchConfirm>();
  readonly launching = input(false);
  readonly screeningReview = input(false);

  readonly selectedModel = linkedSignal<string>(() => this.dialog().selectedModel);

  readonly confirm = output<string>();
  readonly modelChange = output<string>();
  readonly cancel = output<void>();

  onModelChange(model: string): void {
    this.selectedModel.set(model);
    this.modelChange.emit(model);
  }

  isSelectedModelUnavailable(): boolean {
    const m = this.selectedModel().trim();
    return Boolean(m) && typeof this.ws.isModelUnavailable === 'function' && this.ws.isModelUnavailable(m);
  }
}

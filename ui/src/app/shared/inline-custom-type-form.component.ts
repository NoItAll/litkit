import { Component, inject, input, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ToastService } from '../core/toast.service';
import { type CustomClaimType, extractError } from '../core/ui-utils';
import { WorkspaceStateService } from '../core/workspace-state.service';

@Component({
  selector: 'lk-inline-custom-type-form',
  standalone: true,
  imports: [FormsModule],
  template: `
    <div class="inline-custom-type-form" (keydown.escape)="onCancel($event)">
      <input
        type="text"
        [(ngModel)]="name"
        (ngModelChange)="err.set('')"
        [name]="fieldPrefix() + 'Name'"
        [placeholder]="namePlaceholder()"
        maxlength="40"
        aria-label="Custom claim type name"
        (keydown.enter)="onEnter($event)"
      />
      <input
        type="text"
        [(ngModel)]="description"
        (ngModelChange)="err.set('')"
        [name]="fieldPrefix() + 'Desc'"
        [placeholder]="descriptionPlaceholder()"
        maxlength="240"
        aria-label="Custom claim type description"
        (keydown.enter)="onEnter($event)"
      />
      @if (err()) {
        <span class="custom-type-err" role="alert">{{ err() }}</span>
      }
      <div class="row between">
        <button type="button" class="ghost sm" (click)="cancel()">Cancel</button>
        <button
          type="button"
          class="primary sm"
          [disabled]="!name.trim() || saving()"
          (click)="save()"
        >
          {{ saving() ? 'Adding…' : submitLabel() }}
        </button>
      </div>
    </div>
  `,
  styles: [`
    .inline-custom-type-form {
      display: flex;
      flex-direction: column;
      gap: 0.35rem;
      padding: 0.45rem 0.55rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface-2);
    }
    .custom-type-err {
      font-size: 0.75rem;
      color: var(--danger-fg);
    }
  `],
})
export class InlineCustomTypeFormComponent {
  private readonly ws = inject(WorkspaceStateService, { optional: true });
  private readonly toast = inject(ToastService);

  readonly fieldPrefix = input<string>('customType');
  readonly namePlaceholder = input<string>('Name (e.g. Hypothesis, Mechanism)…');
  readonly descriptionPlaceholder = input<string>('Optional description (shown to agents)…');
  readonly submitLabel = input<string>('Add type');

  readonly created = output<CustomClaimType>();
  readonly cancelled = output<void>();

  readonly saving = signal(false);
  readonly err = signal('');
  name = '';
  description = '';

  onEnter(ev: Event): void {
    ev.preventDefault();
    ev.stopPropagation();
    void this.save();
  }

  onCancel(ev: Event): void {
    ev.stopPropagation();
    this.cancel();
  }

  cancel(): void {
    this.err.set('');
    this.name = '';
    this.description = '';
    this.cancelled.emit();
  }

  async save(): Promise<void> {
    if (!this.ws || !this.name.trim() || this.saving()) return;
    this.saving.set(true);
    this.err.set('');
    try {
      const added = await this.ws.addCustomClaimType(this.name, this.description);
      this.name = '';
      this.description = '';
      this.toast.show(`Added custom claim type "${added.label}"`, 'success');
      this.created.emit(added);
    } catch (e) {
      this.err.set(extractError(e, 'Could not add custom claim type'));
    } finally {
      this.saving.set(false);
    }
  }
}

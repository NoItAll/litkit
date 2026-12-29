import { Component, ElementRef, afterRenderEffect, input, output, viewChild } from '@angular/core';
import { shortModelName } from '../core/ui-utils';
import { ModelPickerComponent } from './model-picker.component';

@Component({
  selector: 'lk-chat-model-popover',
  standalone: true,
  imports: [ModelPickerComponent],
  template: `
    <div class="model-popover" role="dialog" aria-label="Model & thinking" (click)="$event.stopPropagation()">
      <div class="opt-head">
        <span class="opt-title">Model &amp; thinking</span>
        <button type="button" class="ghost sm" (click)="close.emit()" aria-label="Close">×</button>
      </div>

      <div class="opt-section">
        <label class="opt-field">
          <span class="opt-lbl">Primary LLM</span>
          <lk-model-picker
            [model]="selectedModel()"
            ariaLabel="Primary LLM"
            [disabled]="isRunning()"
            [syncRev]="syncRev()"
            (modelChange)="modelSelected.emit($event)"
          />
        </label>
        @if (effectiveModelUnavailable()) {
          <div class="opt-warn"><span class="unavailable-badge">(unavailable)</span> Selected model is not currently available in OpenCode.</div>
        }
        @if (isDocChat()) {
          <label class="opt-field">
            <span class="opt-lbl">Secondary LLM (full-source brief)</span>
            <lk-model-picker
              [model]="smallModel()"
              [placeholder]="smallModelPlaceholder()"
              ariaLabel="Secondary LLM (full-source brief)"
              [disabled]="isRunning()"
              [syncRev]="syncRev()"
              (modelChange)="smallModelSelected.emit($event)"
            />
          </label>
          <div class="opt-context-hint muted opt-sec-meta">
            @if (smallModel().trim()) {
              <span>Override for this chat.</span>
              <button type="button" class="link-btn" [disabled]="isRunning()" (click)="smallModelSelected.emit('')">Reset to default</button>
            } @else if (workspaceSmallModel()) {
              <span>Using workspace Secondary LLM ({{ shortModel(workspaceSmallModel()) }}).</span>
              @if (effectiveModelId() && effectiveModelId() !== workspaceSmallModel()) {
                <button type="button" class="link-btn" [disabled]="isRunning()" (click)="smallModelSelected.emit(effectiveModelId())">Use chat model</button>
              }
            } @else if (!fullSource()) {
              <span>Used when Full source brief is enabled in Options.</span>
            }
          </div>
          @if (!fullSource() && (smallModel().trim() || workspaceSmallModel())) {
            <div class="opt-context-hint muted">Used when Full source brief is enabled in Options.</div>
          }
          @if (effectiveSmallModelUnavailable()) {
            <div class="opt-warn"><span class="unavailable-badge">(unavailable)</span> Secondary model is not currently available in OpenCode.</div>
          }
        }
        @if (availableVariants().length > 0) {
          <label class="opt-field">
            <span class="opt-lbl">Thinking</span>
            <select
              #thinkingSelect
              class="thinking-select"
              [disabled]="isRunning()"
              aria-label="Thinking effort"
              (change)="thinkingSelected.emit($any($event.target).value)"
            >
              <option value="" [selected]="effectiveThinkingValue() === ''">Auto</option>
              @for (v of availableVariants(); track v) {
                <option [value]="v" [selected]="effectiveThinkingValue() === v">{{ formatVariant()(v) }}</option>
              }
            </select>
          </label>
        }
        @if (hasMessages()) {
          <div class="opt-context-hint muted">Resetting thinking effort to Auto starts a fresh session while keeping recent chat context.</div>
        }
      </div>
    </div>
  `,
  styles: [`
    .model-popover {
      position: absolute;
      left: 0.75rem;
      right: 0.75rem;
      bottom: calc(100% + 4px);
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      box-shadow: var(--shadow-md);
      padding: 0.55rem 0.65rem;
      z-index: 46;
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
      max-height: 410px;
      overflow-y: auto;
    }
    .opt-head { display: flex; align-items: center; justify-content: space-between; gap: 0.35rem; }
    .opt-title { font-size: 0.8rem; font-weight: 640; color: var(--text); }
    .opt-section { display: flex; flex-direction: column; gap: 0.4rem; }
    .opt-field {
      display: grid;
      grid-template-columns: 68px minmax(0, 1fr);
      align-items: center;
      gap: 0.45rem;
      font-size: 0.8rem;
    }
    .opt-lbl { color: var(--muted); font-weight: 540; }
    .opt-warn { font-size: 0.75rem; color: var(--warn-fg); }
    .opt-context-hint { font-size: 0.72rem; line-height: 1.35; }
    .opt-sec-meta { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0.35rem; }
    .thinking-select { min-height: 30px; width: 100%; font-size: 0.8rem; padding: 0 0.45rem; }
  `],
})
export class ChatModelPopoverComponent {
  readonly shortModel = shortModelName;

  readonly selectedModel = input<string>('');
  readonly smallModel = input<string>('');
  readonly smallModelPlaceholder = input<string>('');
  readonly workspaceSmallModel = input<string>('');
  readonly effectiveModelId = input<string>('');
  readonly isDocChat = input<boolean>(false);
  readonly fullSource = input<boolean>(false);
  readonly effectiveModelUnavailable = input<boolean>(false);
  readonly effectiveSmallModelUnavailable = input<boolean>(false);
  readonly availableVariants = input<string[]>([]);
  readonly effectiveThinkingValue = input<string>('');
  readonly hasMessages = input<boolean>(false);
  readonly isRunning = input<boolean>(false);
  readonly syncRev = input<number>(0);
  readonly formatVariant = input.required<(v: string) => string>();

  readonly close = output<void>();
  readonly modelSelected = output<string>();
  readonly smallModelSelected = output<string>();
  readonly thinkingSelected = output<string>();

  private readonly thinkingSelect = viewChild<ElementRef<HTMLSelectElement>>('thinkingSelect');

  constructor() {
    afterRenderEffect(() => {
      this.availableVariants();
      this.syncRev();
      const want = this.effectiveThinkingValue();
      const el = this.thinkingSelect()?.nativeElement;
      if (el && el.value !== want) el.value = want;
    });
  }
}

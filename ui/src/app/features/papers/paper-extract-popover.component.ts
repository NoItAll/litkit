import { Component, inject, input } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { InlineCustomTypeFormComponent } from '../../shared/inline-custom-type-form.component';
import { ModelPickerComponent } from '../../shared/model-picker.component';
import { PapersStore } from './papers.store';

@Component({
  selector: 'lk-paper-extract-popover',
  standalone: true,
  imports: [FormsModule, InlineCustomTypeFormComponent, ModelPickerComponent],
  template: `
    @let sel = source();
    <div class="pop-anchor panel-extract-anchor">
      <button
        type="button"
        class="sm panel-extract-btn"
        [class.active-btn]="store.extractOpen()"
        [attr.aria-expanded]="store.extractOpen()"
        aria-haspopup="dialog"
        (click)="store.toggleExtractMenu($event)"
        title="Extract aims, findings, limitations, and more with /read"
      >
        Extract…
      </button>
      @if (store.extractOpen()) {
        <div class="popover-box extract-pop" role="dialog" aria-label="Extract from source" (click)="$event.stopPropagation()">
          <div class="extract-mode-row extract-scope">
            <label class="check-inline">
              <input type="radio" name="extractFor" [checked]="!store.extractFor()" (change)="store.extractFor.set(false)" />
              <span>This source</span>
            </label>
            <label class="check-inline">
              <input type="radio" name="extractFor" [checked]="store.extractFor()" (change)="store.startExtractFor()" />
              <span>For a question</span>
            </label>
          </div>

          @if (store.extractFor()) {
            <select [(ngModel)]="store.extractRq" name="extractRq" aria-label="Question">
              <option value="">New question…</option>
              @for (q of store.questions(); track String(q['id'])) {
                <option [value]="String(q['id'])">{{ q['statement'] }}</option>
              }
            </select>
            @if (!store.extractRq) {
              <input type="text" [(ngModel)]="store.extractNewRq" name="extractNewRq" placeholder="Type your question; it is saved" aria-label="New question" />
            }
            <p class="muted extract-hint">
              {{ store.isTranscript(sel) ? 'Returns the passages that speak to it.' : 'Returns findings and cited claims that speak to it.' }}
            </p>
          } @else {
            <div class="extract-checks">
              @for (t of store.extractTargets(sel); track t.key) {
                <label class="check-inline" [title]="t.hint">
                  <input
                    type="checkbox"
                    [checked]="store.extractOnly().has(t.key)"
                    (change)="store.toggleExtractOnly(t.key, $any($event.target).checked)"
                  />
                  <span>{{ t.label }}</span>
                </label>
              }
              <button
                type="button"
                class="claim-kind-pill claim-kind-add extract-add-ct"
                [class.active]="store.extractAddingCustomType()"
                (click)="store.toggleExtractAddCustomType()"
              >
                + Custom type
              </button>
            </div>

            @if (store.extractAddingCustomType()) {
              <lk-inline-custom-type-form
                fieldPrefix="extractCustomType"
                namePlaceholder="Name (e.g. Architecture)"
                descriptionPlaceholder="Description (e.g. Software or system architecture described in the paper)"
                submitLabel="Add"
                (created)="store.onExtractCustomTypeCreated($event)"
                (cancelled)="store.cancelExtractAddCustomType()"
              />
            }

            <div class="extract-mode-row">
              <label class="check-inline">
                <input type="radio" name="extractMode" value="search" [checked]="store.extractMode() === 'search'" (change)="store.extractMode.set('search')" />
                <span>search</span>
              </label>
              <label class="check-inline">
                <input type="radio" name="extractMode" value="full" [checked]="store.extractMode() === 'full'" (change)="store.extractMode.set('full')" />
                <span>full</span>
              </label>
            </div>
            @if (store.extractChanged()) {
              <button
                type="button"
                class="link-btn extract-hint"
                title="Ticked fields from now on in every source, and used by Extract on add (search/full applies to this run only)"
                (click)="store.saveExtractDefaults()"
              >
                Make this my default
              </button>
            }
          }

          <div class="extract-model-row">
            <span class="muted tiny-hint">Model (optional — defaults to Secondary LLM unless overridden)</span>
            <lk-model-picker
              [model]="store.extractModel()"
              [placeholder]="store.extractModelPlaceholder(sel)"
              ariaLabel="Extraction model"
              [disabled]="!store.ws.online()"
              (modelChange)="store.extractModel.set($event)"
            />
          </div>

          <div class="row between">
            <button type="button" class="ghost sm" (click)="store.closeExtractMenu()">Cancel</button>
            <button
              type="button"
              class="primary sm"
              [disabled]="!store.ws.online() || (store.extractFor() ? !store.extractRq && !store.extractNewRq.trim() : store.extractKeys(sel).length === 0)"
              (click)="store.runExtract(sel)"
            >
              Run
            </button>
          </div>
        </div>
      }
    </div>
  `,
  styles: [`
    .pop-anchor { position: relative; }
    .panel-extract-anchor { flex: 0 0 auto; }
    .panel-extract-btn { min-height: 26px; padding: 0.15rem 0.55rem; font-size: 0.78rem; }
    .popover-box {
      position: absolute;
      right: 0;
      top: calc(100% + 4px);
      z-index: 40;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      box-shadow: var(--shadow-md);
      padding: 0.65rem 0.75rem;
      display: flex;
      flex-direction: column;
      gap: 0.45rem;
    }
    .extract-pop { width: min(300px, calc(100vw - 24px)); max-height: calc(100vh - 140px); overflow-y: auto; }
    .extract-pop select { max-width: 100%; }
    .extract-pop .extract-scope { padding: 0 0 0.35rem; border-top: 0; border-bottom: 1px solid var(--border); }
    .extract-hint { margin: 0; font-size: 0.8rem; }
    .extract-checks { display: flex; flex-direction: column; gap: 0.35rem; max-height: 240px; overflow-y: auto; padding-right: 0.2rem; }
    .extract-add-ct { align-self: flex-start; margin-top: 0.1rem; }
    .extract-mode-row { display: flex; gap: 0.85rem; padding-top: 0.35rem; border-top: 1px solid var(--border); }
    .extract-model-row { display: flex; flex-direction: column; gap: 0.25rem; padding-top: 0.35rem; border-top: 1px solid var(--border); }
    .extract-model-row lk-model-picker { width: 100%; --model-picker-max-width: 100%; }
    .claim-kind-pill {
      min-height: 24px;
      padding: 0.14rem 0.5rem;
      font-size: 0.76rem;
      font-weight: 500;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border);
      background: var(--surface-2);
      color: var(--text);
      cursor: pointer;
    }
    .claim-kind-add { border-style: dashed; color: var(--muted); }
    .claim-kind-add.active { border-style: solid; background: var(--accent); border-color: var(--accent); color: var(--accent-ink); }
    .tiny-hint { font-size: 0.75rem; }
    @media (max-width: 1180px) {
      .panel-extract-btn { padding: 0.12rem 0.42rem; font-size: 0.74rem; }
    }
  `],
})
export class PaperExtractPopoverComponent {
  readonly store = inject(PapersStore);
  readonly source = input.required<Record<string, unknown>>();
  readonly String = String;
}

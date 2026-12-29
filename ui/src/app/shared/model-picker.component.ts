import { Component, ElementRef, afterRenderEffect, computed, inject, input, output, viewChild } from '@angular/core';
import { shortModelName } from '../core/ui-utils';
import { WorkspaceModelOption, WorkspaceStateService } from '../core/workspace-state.service';

interface ModelGroup {
  provider: string;
  items: WorkspaceModelOption[];
}

@Component({
  selector: 'lk-model-picker',
  standalone: true,
  template: `
    @if (!ws.online() && ws.models().length === 0) {
      <select class="model-select" disabled [attr.aria-label]="ariaLabel()">
        <option [value]="model()" [selected]="true">{{ model() ? shortName(model()) + ' (offline)' : 'Offline' }}</option>
      </select>
    } @else {
      <select
        #selectEl
        class="model-select"
        [disabled]="disabled()"
        [attr.aria-label]="ariaLabel()"
        (change)="onChange($event)"
      >
        <option value="" [selected]="model() === ''">{{ defaultLabel() }}</option>
        @if (groupedModels().length > 1) {
          @for (g of groupedModels(); track g.provider) {
            <optgroup [label]="g.provider">
              @for (m of g.items; track m.id) {
                <option [value]="m.id" [selected]="model() === m.id">{{ optionLabel(m) }}</option>
              }
            </optgroup>
          }
        } @else {
          @for (m of ws.models(); track m.id) {
            <option [value]="m.id" [selected]="model() === m.id">{{ optionLabel(m) }}</option>
          }
        }
        @if (model() && !hasModel(model())) {
          <option [value]="model()" [selected]="true">{{ model() }}</option>
        }
      </select>
    }
  `,
  styles: [`
    :host { display: inline-flex; min-width: 0; max-width: 100%; }
    .model-select {
      min-height: 30px;
      width: 100%;
      max-width: var(--model-picker-max-width, min(240px, 100%));
      font-size: 0.8rem;
      padding: 0 0.5rem;
      text-overflow: ellipsis;
    }
  `],
})
export class ModelPickerComponent {
  readonly ws = inject(WorkspaceStateService);
  readonly selectEl = viewChild<ElementRef<HTMLSelectElement>>('selectEl');

  readonly model = input<string>('');
  readonly disabled = input<boolean>(false);
  readonly placeholder = input<string>('');
  readonly ariaLabelInput = input<string>('', { alias: 'ariaLabel' });
  readonly syncRev = input<number>(0);
  readonly modelChange = output<string>();

  constructor() {
    afterRenderEffect(() => {
      const el = this.selectEl()?.nativeElement;
      const val = this.model();
      this.syncRev();
      this.ws.online();
      this.ws.models();
      this.groupedModels();
      if (el && el.value !== val) {
        el.value = val;
      }
    });
  }

  readonly groupedModels = computed<ModelGroup[]>(() => {
    const map = new Map<string, WorkspaceModelOption[]>();
    for (const m of this.ws.models()) {
      const provider = m.provider || (m.id.includes('/') ? m.id.slice(0, m.id.indexOf('/')) : 'OpenCode');
      const list = map.get(provider);
      if (list) list.push(m);
      else map.set(provider, [m]);
    }
    return Array.from(map.entries()).map(([provider, items]) => ({ provider, items }));
  });

  readonly defaultLabel = computed(() => {
    if (this.placeholder()) return this.placeholder();
    const def = this.ws.effectivePrimaryModel();
    return def ? `Default (${this.shortName(def)})` : 'OpenCode default';
  });

  readonly ariaLabel = computed(() => this.ariaLabelInput() || this.placeholder() || 'Select model');

  optionLabel(m: WorkspaceModelOption): string {
    const mid = m.model || this.shortName(m.id);
    if (m.name && m.name !== mid && m.name !== m.id) {
      return `${m.name} (${mid})`;
    }
    return this.groupedModels().length > 1 ? mid : m.id;
  }

  readonly shortName = shortModelName;

  hasModel(id: string): boolean {
    return this.ws.models().some((m) => m.id === id);
  }

  onChange(ev: Event): void {
    const el = ev.target as HTMLSelectElement;
    this.modelChange.emit(el.value);
  }
}

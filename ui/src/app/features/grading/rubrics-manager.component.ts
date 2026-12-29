import { Component, ElementRef, inject, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ExportMenuComponent } from '../../shared/export-menu.component';
import { GradingStore } from './grading.store';

@Component({
  selector: 'lk-rubrics-manager',
  standalone: true,
  imports: [FormsModule, ExportMenuComponent],
  template: `
    <div class="page-wrap">
      <header class="page-head row between">
        <div>
          <h1>Rubrics</h1>
          <p class="muted sub-line">Reusable grading scales and criteria (all marks and grades are strictly human-only).</p>
        </div>
        <div class="row">
          <button type="button" class="sm" [disabled]="store.saving()" (click)="store.seedRubric('expose-standard')">+ Exposée preset</button>
          <button type="button" class="sm" [disabled]="store.saving()" (click)="store.seedRubric('thesis-standard')">+ Thesis (1.0–5.0)</button>
          <button type="button" class="sm" [disabled]="store.saving()" (click)="store.seedRubric('artifacts-interviews')">+ Interviews preset</button>
          <button type="button" class="primary" (click)="store.toggleRubricForm()">
            {{ store.rubricFormOpen() ? 'Close' : '+ Custom Rubric' }}
          </button>
        </div>
      </header>

      @if (store.rubricsError()) {
        <div class="alert row between">
          <span>{{ store.rubricsError() }}</span>
          <button type="button" class="sm" (click)="store.retryLoadLists()">Retry</button>
        </div>
      }

      @if (store.pendingPresetCollision(); as presetKey) {
        <div class="alert warn row between">
          <span>
            Preset <strong>{{ store.presetTitle(presetKey) }}</strong> (<span class="mono">{{ presetKey }}</span>) already exists.
            Adding it directly would overwrite existing customizations.
          </span>
          <div class="row nowrap">
            <button type="button" class="primary sm" [disabled]="store.saving()" (click)="store.addPresetCopy(presetKey)">Add a copy</button>
            <button type="button" class="danger sm" [disabled]="store.saving()" (click)="store.confirmOverwritePreset(presetKey)">Overwrite existing</button>
            <button type="button" class="ghost sm" (click)="store.pendingPresetCollision.set('')">Cancel</button>
          </div>
        </div>
      }

      @if (store.rubricFormOpen()) {
        <section class="card" #rubricFormCard>
          <h2>{{ store.editingRubricSlug ? 'Edit Rubric' : 'New Custom Rubric' }}</h2>
          @if (store.editingRubricUsageCount() > 0) {
            <div class="alert warn">
              Used by {{ store.editingRubricUsageCount() }} {{ store.editingRubricUsageCount() === 1 ? 'dossier' : 'dossiers' }} —
              changing criteria keys or scale options affects those dossiers.
            </div>
          }
          @if (store.rubricFormCollision(); as col) {
            <div class="alert warn row between">
              <span>
                A rubric named <strong>{{ col['title'] }}</strong> (<span class="mono">{{ col['slug'] }}</span>) already exists.
              </span>
              <div class="row nowrap">
                <button type="button" class="primary sm" [disabled]="store.saving()" (click)="store.saveRubricAsCopy()">
                  Save as copy ({{ store.nextCopySlugForTitle(store.rbTitle) }})
                </button>
                <button type="button" class="ghost sm" (click)="store.rubricFormCollision.set(null)">Cancel</button>
              </div>
            </div>
          }
          @if (store.confirmSaveInUseRubric()) {
            <div class="alert warn row between">
              <span>
                Used by {{ store.editingRubricUsageCount() }} {{ store.editingRubricUsageCount() === 1 ? 'dossier' : 'dossiers' }}.
                Confirm updating criteria or scale for these dossiers?
              </span>
              <div class="row nowrap">
                <button type="button" class="danger sm" [disabled]="store.saving()" (click)="store.saveRubric(true)">Confirm update</button>
                <button type="button" class="ghost sm" (click)="store.confirmSaveInUseRubric.set(false)">Cancel</button>
              </div>
            </div>
          }
          <form class="stack" (ngSubmit)="store.saveRubric()">
            <div class="form-grid">
              <label class="field grow">
                <span class="label">Title *</span>
                <input
                  type="text"
                  [ngModel]="store.rbTitle"
                  (ngModelChange)="store.rbTitle = $event; store.rubricFormCollision.set(null)"
                  name="rbTitle"
                  placeholder="e.g. Master Thesis Seminar Rubric"
                  required
                />
              </label>
              <label class="field grow">
                <span class="label">Scale (comma-separated)</span>
                <input type="text" [(ngModel)]="store.rbScaleText" name="rbScale" placeholder="1.0, 1.3, 1.7, 2.0, 2.3, 2.7, 3.0, 4.0, 5.0" required />
              </label>
            </div>

            <div class="field">
              <div class="row between">
                <span class="label">Criteria</span>
                <button type="button" class="ghost sm" (click)="store.addCriterionRow()">+ Add criterion</button>
              </div>
              <div class="stack-xs">
                @for (row of store.rbCriteriaRows; track $index) {
                  <div class="crit-editor-row row">
                    <input
                      type="text"
                      class="grow"
                      [ngModel]="row.label"
                      (ngModelChange)="store.updateCriterionRow($index, 'label', $event)"
                      [name]="'rbRowLabel_' + $index"
                      placeholder="Criterion name (e.g. Research Questions)"
                    />
                    <input
                      type="text"
                      class="grow"
                      [ngModel]="row.description"
                      (ngModelChange)="store.updateCriterionRow($index, 'description', $event)"
                      [name]="'rbRowDesc_' + $index"
                      placeholder="Optional description or weight…"
                    />
                    <button
                      type="button"
                      class="ghost sm danger-text"
                      [disabled]="store.rbCriteriaRows.length <= 1"
                      (click)="store.removeCriterionRow($index)"
                      aria-label="Remove criterion"
                    >
                      ×
                    </button>
                  </div>
                }
              </div>
            </div>

            <label class="field">
              <span class="label">Or bulk paste criteria (optional, one per line)</span>
              <textarea
                [ngModel]="store.rbCriteriaText"
                (ngModelChange)="store.onBulkCriteriaTextChange($event)"
                name="rbCrit"
                rows="2"
                placeholder="rqs: Research Questions | Focused and aligned with methodology"
              ></textarea>
            </label>

            @if (store.rubricFormError()) {
              <div class="danger-text tiny-note">{{ store.rubricFormError() }}</div>
            }

            <div class="row end">
              <button type="button" class="ghost sm" (click)="store.cancelRubricForm()">Cancel</button>
              <button type="submit" class="primary sm" [disabled]="store.saving() || !store.rbTitle.trim()">
                {{ store.saving() ? 'Saving…' : 'Save Rubric' }}
              </button>
            </div>
          </form>
        </section>
      }

      @if (!store.listLoadedOnce() && store.listLoading()) {
        <div class="empty">Loading rubrics…</div>
      } @else if (store.rubrics().length === 0 && !store.rubricsError()) {
        <div class="empty">
          No rubrics yet. Use a preset above (Exposée, Thesis 1.0–5.0, or Interviews) or create your own.
        </div>
      } @else if (store.rubrics().length > 0) {
        <div class="stack">
          @for (rb of store.rubrics(); track String(rb['id'])) {
            @let usage = store.rubricUsageCount(String(rb['id']));
            <section class="card">
              <div class="row between mb-xs">
                <div>
                  <div class="row">
                    <h2 class="mb-0">{{ rb['title'] }}</h2>
                    @if (usage > 0) {
                      <span class="chip">Used by {{ usage }} {{ usage === 1 ? 'dossier' : 'dossiers' }}</span>
                    }
                  </div>
                  <div class="muted mono sub-meta">{{ rb['slug'] }} · Scale: {{ store.rubricScale(rb).join(' · ') }}</div>
                </div>
                <div class="row">
                  <button type="button" class="ghost sm" (click)="store.editRubric(rb)">Edit</button>
                  <lk-export-menu kind="rubric" [entityId]="String(rb['id'])" [compact]="true" />
                  @if (store.confirmDeleteRubricId() === String(rb['id'])) {
                    @if (usage > 0) {
                      <span class="danger-text tiny-note">
                        Used by {{ usage }} {{ usage === 1 ? 'dossier' : 'dossiers' }} — deleting unbinds it.
                      </span>
                    }
                    <button type="button" class="danger sm" (click)="store.deleteRubric(String(rb['id']))">Confirm delete</button>
                    <button type="button" class="ghost sm" (click)="store.confirmDeleteRubricId.set('')">Cancel</button>
                  } @else {
                    <button type="button" class="ghost sm danger-text" (click)="store.confirmDeleteRubricId.set(String(rb['id']))">Delete</button>
                  }
                </div>
              </div>
              <div class="crit-chips">
                @for (c of store.rubricCriteria(rb); track c.key) {
                  <div class="crit-item">
                    <strong>{{ c.label }}</strong>
                    @if (c.description) {
                      <span class="muted"> — {{ c.description }}</span>
                    }
                  </div>
                }
              </div>
            </section>
          }
        </div>
      }
    </div>
  `,
  styles: [`
    .page-head h1 { margin-bottom: 0.15rem; }
    .sub-line { margin: 0; font-size: 0.88rem; }
    .form-grid { display: flex; gap: 0.75rem; flex-wrap: wrap; }
    .crit-chips { display: flex; flex-direction: column; gap: 0.3rem; margin-top: 0.45rem; font-size: 0.85rem; }
    .crit-editor-row { gap: 0.4rem; }
    .tiny-note { font-size: 0.8rem; }
  `],
})
export class RubricsManagerComponent {
  readonly store = inject(GradingStore);
  readonly String = String;
  readonly rubricFormCard = viewChild<ElementRef<HTMLElement>>('rubricFormCard');

  scrollFormIntoView(): void {
    this.rubricFormCard()?.nativeElement.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
}

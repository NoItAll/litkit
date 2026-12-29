import { Component, inject, input } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { GradingStore } from './grading.store';

@Component({
  selector: 'lk-grading-rubric-grade-tab',
  standalone: true,
  imports: [FormsModule],
  template: `
    @let ev = evaluation();
    <div class="panel-scroll stack">
      <section class="sub-card">
        <div class="row between mb-xs">
          <h3 class="mb-0">Overall Grade &amp; Assessment (Human-only)</h3>
          @if (store.gradeDirty()) {
            <span class="chip warn-chip">Unsaved</span>
          } @else if (ev['overall_grade'] || ev['overall_comment']) {
            <span class="chip ok-chip">Saved</span>
          }
        </div>
        <form class="stack-xs" (ngSubmit)="store.saveOverallGrade()">
          <div class="row">
            <input
              type="text"
              [ngModel]="store.overallGradeDraft"
              (ngModelChange)="store.overallGradeDraft = $event; store.markGradeDirty()"
              name="oGrade"
              class="small-in"
              placeholder="e.g. 1.7 / Pass"
              aria-label="Overall grade"
            />
            <button type="submit" class="primary sm" [disabled]="store.saving()">Save Grade</button>
          </div>
          <textarea
            [ngModel]="store.overallCommentDraft"
            (ngModelChange)="store.overallCommentDraft = $event; store.markGradeDirty()"
            name="oComment"
            rows="3"
            placeholder="Overall feedback summary for the exported grading report…"
          ></textarea>
        </form>
      </section>

      <section class="sub-card">
        <div class="row between mb-xs">
          <h3 class="mb-0">Rubric</h3>
          <div class="row">
            <select [ngModel]="store.selectedRubricId()" (ngModelChange)="store.selectRubric($event)" name="selRub" class="sm-select">
              <option value="">Select rubric…</option>
              @for (rb of store.rubrics(); track String(rb['id'])) {
                <option [value]="String(rb['id'])">{{ rb['title'] }}</option>
              }
            </select>
            <button type="button" class="ghost sm" (click)="store.openRubricsPage()">Manage</button>
          </div>
        </div>

        @if (store.activeRubric(); as rb) {
          @let scale = store.rubricScale(rb);
          <div class="stack-xs">
            @for (cr of store.rubricCriteria(rb); track cr.key) {
              @let status = store.criterionStatus(cr.key);
              @let curMark = store.markDraft(cr.key);
              <div class="rubric-row">
                <div class="row between">
                  <div class="row">
                    <strong>{{ cr.label }}</strong>
                    @if (status === 'saving') {
                      <span class="chip">Saving…</span>
                    } @else if (status === 'unsaved') {
                      <span class="chip warn-chip">Unsaved</span>
                    } @else if (status === 'saved') {
                      <span class="chip ok-chip">Saved</span>
                    }
                  </div>
                  <div class="row">
                    @if (scale.length > 0) {
                      <select
                        class="sm-select"
                        [ngModel]="curMark"
                        (ngModelChange)="store.setMarkDraft(cr.key, $event)"
                        (change)="store.onRubricMarkSelectChange(cr.key, $any($event.target).value)"
                        [name]="'mk_' + cr.key"
                      >
                        <option value="">—</option>
                        @if (store.isMarkOffScale(curMark, scale)) {
                          <option [value]="curMark">{{ curMark }} (no longer on the scale)</option>
                        }
                        @for (opt of scale; track $index) {
                          <option [value]="opt">{{ opt }}</option>
                        }
                      </select>
                    } @else {
                      <input
                        type="text"
                        class="small-in"
                        [ngModel]="curMark"
                        (ngModelChange)="store.setMarkDraft(cr.key, $event)"
                        (blur)="store.onRubricNoteBlur(cr.key)"
                        [name]="'mk_' + cr.key"
                        placeholder="Mark…"
                      />
                    }
                    <button type="button" class="sm" (click)="store.saveRubricMark(cr.key)">Save</button>
                  </div>
                </div>
                @if (cr.description) {
                  <div class="muted tiny-meta">{{ cr.description }}</div>
                }
                <input
                  type="text"
                  class="full-in"
                  [ngModel]="store.markCommentDraft(cr.key)"
                  (ngModelChange)="store.setMarkCommentDraft(cr.key, $event)"
                  (blur)="store.onRubricNoteBlur(cr.key)"
                  [name]="'mc_' + cr.key"
                  placeholder="Criterion note…"
                />
              </div>
            }
          </div>
        } @else {
          <div class="stack-xs">
            <p class="muted mb-0">Choose a rubric above, apply a quick preset, or create a custom rubric right here:</p>
            <div class="row check-grid">
              <button type="button" class="sm" [disabled]="store.saving()" (click)="store.applyOrSeedPresetOnDossier('expose-standard')">
                Use Exposée preset
              </button>
              <button type="button" class="sm" [disabled]="store.saving()" (click)="store.applyOrSeedPresetOnDossier('thesis-standard')">
                Use Thesis (1.0–5.0)
              </button>
              <button type="button" class="sm" [disabled]="store.saving()" (click)="store.applyOrSeedPresetOnDossier('artifacts-interviews')">
                Use Interviews preset
              </button>
              <button type="button" class="ghost sm" (click)="store.toggleInlineRubric()">
                {{ store.inlineRubricOpen() ? 'Close creator' : '+ Create custom rubric' }}
              </button>
            </div>
            @if (store.inlineRubricOpen()) {
              <form class="stack-xs inline-rubric-box" (ngSubmit)="store.createAndBindInlineRubric()">
                <input
                  type="text"
                  [(ngModel)]="store.inlineRbTitle"
                  name="inRbTitle"
                  class="full-in"
                  placeholder="Rubric title (e.g. Seminar Thesis Rubric)"
                  required
                />
                <input
                  type="text"
                  [(ngModel)]="store.inlineRbScale"
                  name="inRbScale"
                  class="full-in"
                  placeholder="Scale (comma-separated, e.g. 1.0, 1.3, 1.7, 2.0, 3.0, 4.0, 5.0)"
                  required
                />
                @for (row of store.inlineRbRows; track $index) {
                  <div class="row">
                    <input
                      type="text"
                      class="grow"
                      [ngModel]="row.label"
                      (ngModelChange)="store.updateInlineCriterionRow($index, 'label', $event)"
                      [name]="'inRowLbl_' + $index"
                      placeholder="Criterion name"
                    />
                    <input
                      type="text"
                      class="grow"
                      [ngModel]="row.description"
                      (ngModelChange)="store.updateInlineCriterionRow($index, 'description', $event)"
                      [name]="'inRowDesc_' + $index"
                      placeholder="Description (optional)"
                    />
                    <button
                      type="button"
                      class="ghost sm danger-text"
                      [disabled]="store.inlineRbRows.length <= 1"
                      (click)="store.removeInlineCriterionRow($index)"
                      aria-label="Remove criterion"
                    >
                      ×
                    </button>
                  </div>
                }
                <div class="row between">
                  <button type="button" class="ghost sm" (click)="store.addInlineCriterionRow()">+ Add criterion</button>
                  <button type="submit" class="primary sm" [disabled]="store.saving() || !store.inlineRbTitle.trim()">
                    {{ store.saving() ? 'Creating…' : 'Create & Bind Rubric' }}
                  </button>
                </div>
              </form>
            }
          </div>
        }
      </section>
    </div>
  `,
  styles: [`
    :host { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; }
    .panel-scroll { position: relative; flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 0.9rem 1rem 1.5rem; }
    .sub-card { padding: 0.8rem 0.9rem; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--bg); }
    .check-grid { display: flex; flex-wrap: wrap; gap: 0.4rem; }
    .warn-chip { background: var(--warn-bg); color: var(--warn-fg); border-color: var(--warn-fg); }
    .ok-chip { background: var(--ok-bg); color: var(--ok-fg); border-color: var(--ok-fg); }
    .sm-select { min-height: 28px; font-size: 0.8rem; padding: 0 0.45rem; }
    .small-in { width: 120px; min-height: 28px; font-size: 0.82rem; }
    .full-in { width: 100%; min-height: 28px; font-size: 0.82rem; }
    .tiny-meta { font-size: 0.74rem; }
    .inline-rubric-box { padding: 0.65rem; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface); }
    .rubric-row {
      padding: 0.55rem 0.65rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface);
      display: flex;
      flex-direction: column;
      gap: 0.35rem;
    }
  `],
})
export class GradingRubricGradeTabComponent {
  readonly store = inject(GradingStore);
  readonly evaluation = input.required<Record<string, unknown>>();
  readonly String = String;
}

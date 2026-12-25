import { Component, input, output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { CheckBadgeComponent } from '../../shared/check-badge.component';
import { OwnerBadgeComponent } from '../../shared/owner-badge.component';
import { ReviewRqOption } from './review-helpers';
import { REVIEWS_SHARED_STYLES } from './reviews-shared.styles';

@Component({
  selector: 'lk-review-synthesize',
  standalone: true,
  imports: [FormsModule, OwnerBadgeComponent, CheckBadgeComponent],
  template: `
    <section class="card">
      <div class="row between">
        <div>
          <h2>Synthesize across {{ includedCount() }} included source(s)</h2>
          <p class="muted mb-0">
            Open Synth scoped to this review's human-included corpus, or record a synthesized finding directly below.
          </p>
        </div>
        <div class="row">
          <button type="button" class="primary" (click)="openInSynth.emit()">
            Open in Synth (scoped to {{ includedCount() }} included)
          </button>
          <button type="button" [disabled]="exportingCsv()" (click)="exportCsv.emit()">
            {{ exportingCsv() ? 'Exporting…' : 'Export CSV' }}
          </button>
        </div>
      </div>
    </section>

    <section class="card">
      <h2 class="mb-sm">Save Synthesized Finding (sf-)</h2>
      <form class="stack" (ngSubmit)="saveSynthFinding.emit()">
        <textarea
          [ngModel]="sfStatement()"
          (ngModelChange)="sfStatementChange.emit($event)"
          name="sfstmt"
          rows="3"
          placeholder="State the cross-source synthesized finding clearly…"
          required
        ></textarea>
        <div class="form-grid">
          <label class="field grow">
            <span class="label">Answers Research Question (optional)</span>
            @let opts = rqOptions();
            <select
              [ngModel]="sfAnswerRqId()"
              (ngModelChange)="sfAnswerRqIdChange.emit($event)"
              name="sfrq"
            >
              <option value="">None</option>
              @if (opts.reviewOptions.length > 0) {
                <optgroup label="This review's research questions">
                  @for (opt of opts.reviewOptions; track opt.value) {
                    <option [value]="opt.value">{{ opt.label }}</option>
                  }
                </optgroup>
              }
              @if (opts.otherOptions.length > 0) {
                <optgroup label="Other workspace questions">
                  @for (opt of opts.otherOptions; track opt.value) {
                    <option [value]="opt.value">{{ opt.label }}</option>
                  }
                </optgroup>
              }
            </select>
            @if (opts.reviewOptions.length === 0 && opts.otherOptions.length === 0) {
              <span class="muted sub-meta">Add research questions in <strong>Config</strong> or <strong>Knowledge → Questions</strong>.</span>
            }
          </label>
          <label class="field">
            <span class="label" title="GRADE (Grading of Recommendations, Assessment, Development, and Evaluation) rates certainty in the combined body of evidence from High to Very low">GRADE Confidence (optional)</span>
            <select
              [ngModel]="sfGradeLevel()"
              (ngModelChange)="sfGradeLevelChange.emit($event)"
              name="sfgrade"
            >
              <option value="">Not rated</option>
              <option value="high">High</option>
              <option value="moderate">Moderate</option>
              <option value="low">Low</option>
              <option value="very low">Very low</option>
            </select>
          </label>
          <label class="field grow">
            <span class="label">GRADE Basis (optional)</span>
            <input
              type="text"
              [ngModel]="sfGradeBasis()"
              (ngModelChange)="sfGradeBasisChange.emit($event)"
              name="sfbasis"
              placeholder="e.g. 5 empirical studies, consistent results, small samples"
            />
          </label>
        </div>
        <p class="muted sub-meta mb-0">
          <strong>GRADE</strong> rates your overall certainty in the combined evidence (High → Very low) based on study design, consistency, directness, and limitations. <em>Basis</em> is an optional short note explaining your rating.
        </p>
        <div class="row end">
          <button type="submit" class="primary" [disabled]="saving() || !sfStatement().trim()">
            {{ saving() ? 'Saving…' : 'Save Synthesized Finding' }}
          </button>
        </div>
      </form>
    </section>

    <section class="card">
      <h2>Linked Synthesized Findings ({{ linkedSyntheses().length }})</h2>
      @if (linkedSyntheses().length === 0) {
        <p class="muted mb-0">No synthesized findings linked to this review yet.</p>
      } @else {
        <div class="stack">
          @for (sf of linkedSyntheses(); track sf['id']) {
            <div class="synth-row">
              <div class="row between">
                <button type="button" class="link-btn prose" (click)="openItem.emit(String(sf['id']))">
                  {{ sf['statement'] }}
                </button>
                <div class="row nowrap">
                  @if (gradeLevel(sf)) {
                    <span class="chip">GRADE: {{ gradeLevel(sf) }}</span>
                  }
                  <lk-owner-badge [owner]="String(sf['owner'] || 'human')" />
                  <lk-check-badge [state]="String(sf['effective_check_state'] || sf['check_state'] || 'checked')" />
                </div>
              </div>
              <div class="muted mono sub-meta">{{ sf['id'] }}</div>
              @let ansList = answeredQuestions(sf);
              @if (ansList.length > 0) {
                <div class="muted sub-meta">Answers: {{ ansList.join(' · ') }}</div>
              }
            </div>
          }
        </div>
      }
    </section>
  `,
  styles: [
    REVIEWS_SHARED_STYLES,
    `
      :host { display: block; }
      .synth-row { padding: 0.6rem 0; border-top: 1px solid var(--border); }
      .synth-row:first-child { border-top: 0; padding-top: 0; }
    `,
  ],
})
export class ReviewSynthesizeComponent {
  readonly String = String;

  readonly includedCount = input.required<number>();
  readonly rqOptions = input.required<{ reviewOptions: ReviewRqOption[]; otherOptions: ReviewRqOption[] }>();
  readonly linkedSyntheses = input.required<Record<string, unknown>[]>();
  readonly rqLabelById = input<ReadonlyMap<string, string>>(new Map());
  readonly saving = input<boolean>(false);
  readonly exportingCsv = input<boolean>(false);

  readonly sfStatement = input<string>('');
  readonly sfAnswerRqId = input<string>('');
  readonly sfGradeLevel = input<string>('');
  readonly sfGradeBasis = input<string>('');

  readonly sfStatementChange = output<string>();
  readonly sfAnswerRqIdChange = output<string>();
  readonly sfGradeLevelChange = output<string>();
  readonly sfGradeBasisChange = output<string>();

  readonly openInSynth = output<void>();
  readonly exportCsv = output<void>();
  readonly saveSynthFinding = output<void>();
  readonly openItem = output<string>();

  gradeLevel(it: Record<string, unknown>): string {
    const g = it['grade'] as Record<string, unknown> | null | undefined;
    const val = g?.['overall'] ?? g?.['level'];
    return val ? String(val) : '';
  }

  answeredQuestions(sf: Record<string, unknown>): string[] {
    const rels = (sf['relations'] as Record<string, unknown>[] | undefined) ?? [];
    const byId = this.rqLabelById();
    const labels: string[] = [];
    for (const r of rels) {
      if (r['rel'] !== 'answers') continue;
      const dst = String(r['dst_item_id'] ?? '').trim();
      if (dst) labels.push(byId.get(dst) ?? dst);
    }
    return labels;
  }
}

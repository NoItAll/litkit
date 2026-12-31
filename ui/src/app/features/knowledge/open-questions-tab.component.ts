import { Component, inject, input, output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { CiteModalService } from '../../core/cite-modal.service';
import { OwnerBadgeComponent } from '../../shared/owner-badge.component';
import { formatQuestionType } from './knowledge-helpers';

@Component({
  selector: 'lk-open-questions-tab',
  standalone: true,
  imports: [FormsModule, OwnerBadgeComponent],
  template: `
    @if (newQuestionOpen()) {
      <section class="card">
        <div class="row between mb-sm">
          <h2>New Open Question</h2>
          <button type="button" class="ghost sm" (click)="closeNewQuestion.emit()">Cancel</button>
        </div>
        <form class="row" (ngSubmit)="createQuestion.emit()">
          <input
            type="text"
            [ngModel]="newOqText()"
            (ngModelChange)="newOqTextChange.emit($event)"
            name="oqtext"
            placeholder="Question to investigate across your literature…"
            class="grow"
            required
          />
          <label class="check-inline synth-toggle" title="Attach the Synthesized label to this question">
            <input
              type="checkbox"
              [checked]="newOqSynthesized()"
              (change)="newOqSynthesizedChange.emit($any($event.target).checked)"
            />
            <span>Synthesized</span>
          </label>
          <button type="submit" class="primary" [disabled]="!newOqText().trim() || mutating()">Add Question</button>
        </form>
      </section>
    }

    <div class="filter-bar">
      <input
        type="search"
        [ngModel]="oqSearch()"
        (ngModelChange)="oqSearchChange.emit($event)"
        name="oqsearch"
        placeholder="Filter future work & open questions…"
        class="search-input"
      />
      <div class="row chip-group">
        @for (qt of visibleQuestionTypes(); track qt.value) {
          <button
            type="button"
            class="pill"
            [class.active]="oqType() === qt.value"
            (click)="oqTypeChange.emit(qt.value)"
          >
            {{ qt.label }}
          </button>
        }
      </div>
    </div>

    @if (loading()) {
      <div class="empty">Loading future work &amp; open questions…</div>
    } @else if (filteredQuestions().length === 0) {
      <div class="empty">{{ totalDedupedCount() === 0 ? 'No future work or open questions yet. Click + New Question to add one.' : 'No items match the current filter.' }}</div>
    } @else {
      <div class="stack">
        @for (q of filteredQuestions(); track q['id']) {
          <section class="card oq-card">
            <div class="row between">
              <div class="grow">
                <div class="row mb-xs">
                  @if (q['synthesized']) {
                    <span class="chip synth-chip">Synthesized</span>
                  }
                  <span class="chip">{{ formatQuestionType(String(q['type'] || '')) }}</span>
                  @if (q['unanswered']) {
                    <span class="chip unanswered-chip">No answer yet</span>
                  }
                  @if (q['owner']) {
                    <lk-owner-badge [owner]="String(q['owner'])" />
                  }
                  @if (q['source_id']) {
                    <button
                      type="button"
                      class="link-btn tiny-hint muted"
                      (click)="openSource.emit(sourceSlugFn()(String(q['source_id'])))"
                    >
                      {{ sourceTitleYearFn()(String(q['source_id'])) }}
                    </button>
                  }
                </div>
                <div class="prose-sm">{{ q['text'] }}</div>
              </div>
              <div class="row nowrap">
                @if (q['type'] === 'yours' || q['type'] === 'proposed' || q['item_id']) {
                  <button type="button" class="ghost sm" (click)="jumpToClaim.emit(String(q['item_id'] || q['id']))">
                    Inspect
                  </button>
                }
                @if (q['quote_id']) {
                  <button type="button" class="ghost sm" (click)="cite.openQuote(String(q['quote_id']))">
                    View quote
                  </button>
                }
                <button type="button" class="sm" (click)="askInSynth.emit(String(q['text'] || ''))">
                  Ask in Synth →
                </button>
              </div>
            </div>
          </section>
        }
      </div>
    }
  `,
  styles: [`
    .filter-bar { display: flex; align-items: center; gap: 0.45rem; flex-wrap: wrap; margin-bottom: 0.65rem; }
    .search-input { width: 205px; min-height: 30px; }
    .chip-group { gap: 0.26rem; flex-wrap: wrap; }
    .oq-card { padding: 0.8rem 1rem; margin-bottom: 0; }
    .synth-chip { background: var(--accent-soft); color: var(--accent); border-color: transparent; font-weight: 550; }
    .synth-toggle { font-size: 0.82rem; gap: 0.3rem; cursor: pointer; white-space: nowrap; }
    .unanswered-chip { background: var(--warn-bg); color: var(--warn-fg); }
    .tiny-hint { font-size: 0.78rem; }
    .prose-sm { font-family: var(--font-read); font-size: 0.94rem; line-height: 1.55; }
  `],
})
export class OpenQuestionsTabComponent {
  readonly cite = inject(CiteModalService);
  readonly String = String;
  readonly formatQuestionType = formatQuestionType;

  readonly newQuestionOpen = input<boolean>(false);
  readonly newOqText = input<string>('');
  readonly newOqSynthesized = input<boolean>(false);
  readonly mutating = input<boolean>(false);
  readonly loading = input<boolean>(false);
  readonly oqSearch = input<string>('');
  readonly oqType = input<string>('all');
  readonly visibleQuestionTypes = input<Array<{ value: string; label: string }>>([]);
  readonly filteredQuestions = input<Array<Record<string, unknown> & { unanswered?: boolean }>>([]);
  readonly totalDedupedCount = input<number>(0);
  readonly sourceSlugFn = input<(id: string) => string>((id) => id);
  readonly sourceTitleYearFn = input<(id: string) => string>((id) => id);

  readonly closeNewQuestion = output<void>();
  readonly newOqTextChange = output<string>();
  readonly newOqSynthesizedChange = output<boolean>();
  readonly createQuestion = output<void>();
  readonly oqSearchChange = output<string>();
  readonly oqTypeChange = output<string>();
  readonly openSource = output<string>();
  readonly jumpToClaim = output<string>();
  readonly askInSynth = output<string>();
}

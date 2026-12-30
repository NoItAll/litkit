import { Component, ElementRef, afterRenderEffect, computed, inject, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { CheckBadgeComponent } from '../../shared/check-badge.component';
import { OwnerBadgeComponent } from '../../shared/owner-badge.component';
import { SubtabBarComponent, type SubtabItem } from '../../shared/subtab-bar.component';
import type { FindingCategory } from './grading-helpers';
import { GradingStore } from './grading.store';

@Component({
  selector: 'lk-grading-findings-tab',
  standalone: true,
  imports: [FormsModule, OwnerBadgeComponent, CheckBadgeComponent, SubtabBarComponent],
  template: `
    <div class="panel-scroll stack">
      <div class="row between">
        <lk-subtab-bar
          class="grow"
          [tabs]="findingTabs()"
          [activeId]="store.findingFilter()"
          ariaLabel="Review note categories"
          (activeIdChange)="setFindingFilter($event)"
        />
        <button
          type="button"
          class="primary sm"
          (click)="store.toggleCommentForm()"
          title="Add a review note to this dossier"
        >
          {{ store.commentFormOpen() ? 'Close' : '+ Review note' }}
        </button>
      </div>

      @if (store.commentFormOpen()) {
        <form class="sub-card stack-xs" (ngSubmit)="store.submitHumanComment()">
          <div class="row">
            <select [(ngModel)]="store.newCommentCategory" name="cCat" class="sm-select" aria-label="Review note category">
              <option value="quality">Critique</option>
              <option value="cited_claims">Citation</option>
              <option value="materials">Materials</option>
              <option value="own_results">Own Results</option>
              <option value="draft_followup">Follow-up</option>
            </select>
            <input type="text" [(ngModel)]="store.newCommentVerdict" name="cVerdict" class="small-in" placeholder="Label (e.g. note, gap)" aria-label="Review note label" />
            <input type="number" [(ngModel)]="store.newCommentPage" name="cPage" class="page-in" placeholder="p." aria-label="Page number" />
            <input type="number" [(ngModel)]="store.newCommentLine" name="cLine" class="page-in" placeholder="l." aria-label="Line number" />
          </div>
          @if (store.newCommentSourceLabel) {
            <div class="row between tiny-meta">
              <span class="chip">Attachment: {{ store.newCommentSourceLabel }}</span>
              <button type="button" class="ghost sm" (click)="store.clearCommentTargetAttachment()">Unbind attachment</button>
            </div>
          }
          <textarea
            #reviewNoteTextarea
            [(ngModel)]="store.newCommentText"
            name="cText"
            rows="3"
            placeholder="Write your review note… (Cmd/Ctrl+Enter to save)"
            aria-label="Review note"
            (keydown)="store.onReviewNoteKeydown($event)"
            required
          ></textarea>
          @if (store.newCommentQuote) {
            <div class="lk-quote-box quote-snippet">“{{ store.newCommentQuote }}”</div>
          }
          <div class="row end">
            <button type="button" class="ghost sm" (click)="store.clearCommentForm()">Cancel</button>
            <button type="submit" class="primary sm" [disabled]="store.commentSaving() || !store.newCommentText.trim()">
              {{ store.commentSaving() ? 'Saving…' : 'Save Review Note' }}
            </button>
          </div>
        </form>
      }

      @if (store.filteredFindings().length === 0) {
        <div class="empty">
          No review notes yet. Run a check via <strong>Check…</strong>, enable <strong>Allow annotations &amp; review notes</strong> in Grading Chat, or add one manually above.
        </div>
      } @else {
        <div class="stack-xs">
          @for (f of store.filteredFindings(); track String(f['id'])) {
            <article class="finding-card">
              <div class="row between">
                <div class="row">
                  <span class="chip">{{ store.categoryLabel(f['category']) }}</span>
                  <span class="chip mono">{{ f['verdict_kind'] }}</span>
                  @if (store.findingAttachmentTitle(f); as attName) {
                    <span class="chip">{{ attName }}</span>
                  }
                  @if (store.findingPage(f) || store.findingLine(f)) {
                    <button type="button" class="link-btn mono tiny-link" (click)="store.jumpToFinding(f)">
                      {{ store.formatFindingLocator(f) }}
                    </button>
                  } @else if (store.findingAttachmentTitle(f)) {
                    <button type="button" class="link-btn tiny-link" (click)="store.jumpToFinding(f)">Open attachment →</button>
                  }
                </div>
                <div class="row">
                  <lk-owner-badge
                    [owner]="String(f['owner'] || 'agent')"
                    [originActor]="f['origin_actor'] ? String(f['origin_actor']) : null"
                    [originModel]="f['origin_model'] ? String(f['origin_model']) : null"
                  />
                  <lk-check-badge [state]="String(f['check_state'] || 'unchecked')" />
                </div>
              </div>

              @if (f['ai_comment']) {
                <div class="prose-xs">{{ f['ai_comment'] }}</div>
              }
              @if (f['check_note']) {
                <div class="human-note">{{ f['check_note'] }}</div>
              }

              @for (ex of store.findingQuotes(f); track $index) {
                <button
                  type="button"
                  class="lk-quote-box lk-quote-box-btn quote-snippet quote-jump-btn"
                  (click)="store.jumpToFindingQuote(f, ex)"
                  [title]="ex.citedSource ? 'Inspect passage in cited library paper' : 'Jump to this passage in text'"
                >
                  <span class="quote-snippet-head">
                    <span class="tiny-meta muted">{{ ex.label }}</span>
                    <span class="quote-jump-hint">{{ ex.citedSource ? 'Inspect cited paper →' : 'Jump to passage →' }}</span>
                  </span>
                  <span class="quote-snippet-body">“{{ ex.text }}”</span>
                </button>
              }

              <div class="row between mt-xs">
                <div class="row">
                  @if (f['owner'] !== 'human' || f['check_state'] !== 'checked') {
                    <button type="button" class="primary sm" (click)="store.checkFinding(String(f['id']), 'confirm')">Confirm ✓</button>
                  }
                  @if (f['check_state'] !== 'rejected') {
                    <button type="button" class="danger sm" (click)="store.checkFinding(String(f['id']), 'dismiss')">Dismiss ✗</button>
                  }
                  <button type="button" class="ghost sm" (click)="store.startEditFindingNote(f)">Edit note</button>
                </div>
                <div class="row nowrap">
                  @if (store.confirmDeleteFindingId() === String(f['id'])) {
                    <button
                      type="button"
                      class="danger sm"
                      [disabled]="store.deletingFindingId() === String(f['id'])"
                      (click)="store.deleteFinding(String(f['id']))"
                    >
                      {{ store.deletingFindingId() === String(f['id']) ? 'Deleting…' : 'Confirm delete' }}
                    </button>
                    <button type="button" class="ghost sm" [disabled]="store.deletingFindingId() === String(f['id'])" (click)="store.confirmDeleteFindingId.set('')">Cancel</button>
                  } @else {
                    <button type="button" class="ghost sm danger-text" (click)="store.confirmDeleteFindingId.set(String(f['id']))">Delete</button>
                  }
                </div>
              </div>
            </article>
          }
        </div>
      }
    </div>
  `,
  styles: [`
    :host { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; }
    .panel-scroll { position: relative; flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 0.9rem 1rem 1.5rem; }
    .sub-card { padding: 0.8rem 0.9rem; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--bg); }
    .sm-select { min-height: 28px; font-size: 0.8rem; padding: 0 0.45rem; }
    .small-in { width: 120px; min-height: 28px; font-size: 0.82rem; }
    .page-in { width: 62px; min-height: 28px; font-size: 0.82rem; }
    .tiny-meta { font-size: 0.74rem; }
    .tiny-link { font-size: 0.78rem; color: var(--accent); }
    .prose-xs { font-family: var(--font-read); font-size: 0.86rem; line-height: 1.48; }
    .finding-card {
      padding: 0.65rem 0.75rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface);
      display: flex;
      flex-direction: column;
      gap: 0.35rem;
    }
    .human-note { padding: 0.35rem 0.55rem; background: var(--ok-bg); color: var(--ok-fg); border-radius: var(--radius-sm); font-size: 0.83rem; }
    .quote-snippet {
      display: flex;
      flex-direction: column;
      gap: 0.18rem;
    }
    .quote-snippet-head { display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; width: 100%; font-family: var(--font-ui); }
    .quote-jump-hint { font-size: 0.72rem; font-weight: 550; color: var(--accent); opacity: 0.85; }
    .quote-jump-btn:hover .quote-jump-hint { opacity: 1; text-decoration: underline; }
    .quote-snippet-body { display: block; line-height: 1.44; }
  `],
})
export class GradingFindingsTabComponent {
  readonly store = inject(GradingStore);
  readonly String = String;
  readonly reviewNoteTextarea = viewChild<ElementRef<HTMLTextAreaElement>>('reviewNoteTextarea');

  readonly findingTabs = computed<SubtabItem[]>(() => {
    const all = this.store.findings();
    const countCat = (cat: string) => all.reduce((n, f) => n + (String(f['category'] ?? '') === cat ? 1 : 0), 0);
    const defs: Array<{ id: FindingCategory; label: string; count: number }> = [
      { id: 'all', label: 'All', count: all.length },
      { id: 'quality', label: 'Critique', count: countCat('quality') },
      { id: 'cited_claims', label: 'Citations', count: countCat('cited_claims') },
      { id: 'materials', label: 'Materials', count: countCat('materials') },
      { id: 'own_results', label: 'Results', count: countCat('own_results') },
      { id: 'draft_followup', label: 'Follow-up', count: countCat('draft_followup') },
    ];
    return defs.map((d) => ({ id: d.id, label: d.label, count: d.count, empty: d.count === 0 }));
  });

  setFindingFilter(id: string): void {
    this.store.findingFilter.set(id as FindingCategory);
  }

  constructor() {
    let lastTick = 0;
    afterRenderEffect(() => {
      const tick = this.store.reviewNoteFocusTick();
      const open = this.store.commentFormOpen();
      const ta = this.reviewNoteTextarea()?.nativeElement;
      if (tick > 0 && tick !== lastTick && open && ta) {
        lastTick = tick;
        ta.focus();
        ta.setSelectionRange(ta.value.length, ta.value.length);
      }
    });
  }
}

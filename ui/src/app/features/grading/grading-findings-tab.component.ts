import { Component, ElementRef, afterRenderEffect, inject, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { CheckBadgeComponent } from '../../shared/check-badge.component';
import { OwnerBadgeComponent } from '../../shared/owner-badge.component';
import { GradingStore } from './grading.store';

@Component({
  selector: 'lk-grading-findings-tab',
  standalone: true,
  imports: [FormsModule, OwnerBadgeComponent, CheckBadgeComponent],
  template: `
    <div class="panel-scroll stack">
      <div class="row between">
        <div class="row filter-pills">
          <button type="button" class="pill" [class.active]="store.findingFilter() === 'all'" (click)="store.findingFilter.set('all')">All</button>
          <button type="button" class="pill" [class.active]="store.findingFilter() === 'quality'" (click)="store.findingFilter.set('quality')">Critique</button>
          <button type="button" class="pill" [class.active]="store.findingFilter() === 'cited_claims'" (click)="store.findingFilter.set('cited_claims')">Citations</button>
          <button type="button" class="pill" [class.active]="store.findingFilter() === 'materials'" (click)="store.findingFilter.set('materials')">Materials</button>
          <button type="button" class="pill" [class.active]="store.findingFilter() === 'own_results'" (click)="store.findingFilter.set('own_results')">Results</button>
          <button type="button" class="pill" [class.active]="store.findingFilter() === 'draft_followup'" (click)="store.findingFilter.set('draft_followup')">Follow-up</button>
        </div>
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
          @if (store.newCommentQuote) {
            <div class="quote-snippet">“{{ store.newCommentQuote }}”</div>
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
                  class="quote-snippet quote-jump-btn"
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
    .filter-pills { gap: 0.25rem; }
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
      padding: 0.42rem 0.6rem;
      border: 0;
      border-left: 2px solid var(--border-strong);
      border-radius: 0 4px 4px 0;
      background: var(--surface-2);
      font-family: var(--font-read);
      font-size: 0.82rem;
      display: flex;
      flex-direction: column;
      gap: 0.18rem;
      text-align: left;
      white-space: normal;
      width: 100%;
    }
    .quote-jump-btn { cursor: pointer; color: var(--text); min-height: 0; font-weight: 400; transition: border-color 110ms ease, background-color 110ms ease; }
    .quote-jump-btn:hover, .quote-jump-btn:focus-visible { border-left-color: var(--accent); background: var(--hover); }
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

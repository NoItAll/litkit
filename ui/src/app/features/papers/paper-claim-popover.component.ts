import { Component, ElementRef, afterRenderEffect, inject, input, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { InlineCustomTypeFormComponent } from '../../shared/inline-custom-type-form.component';
import { PapersStore } from './papers.store';

@Component({
  selector: 'lk-paper-claim-popover',
  standalone: true,
  imports: [FormsModule, InlineCustomTypeFormComponent],
  template: `
    @let sel = source();
    @if (store.claimDraft(); as draft) {
      <section class="claim-draft-popover" role="dialog" aria-label="Create claim from passage" (click)="$event.stopPropagation()">
        <div class="row between ann-pop-head">
          <div class="row">
            <strong>{{ store.claimDraftActionLabel(draft.kind) }}</strong>
            @if (draft.lines && draft.lines.length > 0) {
              <span class="mono muted">l. {{ draft.lines[0] }}@if (draft.lines[1] && draft.lines[1] !== draft.lines[0]) {–{{ draft.lines[1] }}}</span>
            } @else if (draft.page) {
              <span class="mono muted">{{ store.formatRefPage(sel, draft.page) }}</span>
            }
          </div>
          <button type="button" class="ghost sm" (click)="store.closeClaimDraft()" aria-label="Close claim form">✕</button>
        </div>

        @if (draft.fromChat || !draft.text.trim()) {
          @if (store.selectableSourceQuotes().length > 0) {
            <label class="field">
              <span class="label">Backing quote from this source</span>
              <select
                [ngModel]="draft.quoteId || ''"
                (ngModelChange)="store.setClaimDraftQuoteId($event)"
                name="claimDraftQuoteId"
              >
                <option value="">Paste a verbatim passage below…</option>
                @for (q of store.selectableSourceQuotes(); track String(q['id'])) {
                  <option [value]="String(q['id'])">
                    {{ q['id'] }}@if (store.quoteLocLabel(q); as ql) { ({{ ql }})} — {{ store.truncate(String(q['text'] || ''), 72) }}
                  </option>
                }
              </select>
            </label>
          }
          @if (draft.quoteId) {
            <p class="ann-pop-quote prose">“{{ draft.text }}”</p>
          } @else {
            <label class="field">
              <span class="label">Verbatim backing passage from this source *</span>
              <textarea
                [ngModel]="draft.text"
                (ngModelChange)="store.setClaimDraftText($event)"
                name="claimDraftVerbatim"
                rows="2"
                class="ann-pop-quote-in"
                placeholder="Paste an exact verbatim passage from this source to ground this entry…"
              ></textarea>
            </label>
          }
        } @else {
          <p class="ann-pop-quote prose">“{{ draft.text }}”</p>
        }

        @if (store.claimSupportsMultipleQuotes(draft.kind)) {
          @for (eq of draft.extraQuotes || []; track $index; let idx = $index) {
            <div class="extra-quote-box">
              <div class="row between">
                <span class="label">Additional quotation #{{ idx + 2 }}</span>
                <button type="button" class="ghost sm tiny-x" (click)="store.removeClaimDraftExtraQuote(idx)" aria-label="Remove quotation">✕</button>
              </div>
              @if (store.selectableSourceQuotes().length > 0) {
                <select
                  [ngModel]="eq.quoteId || ''"
                  (ngModelChange)="store.setClaimDraftExtraQuoteId(idx, $event)"
                  [name]="'claimDraftExtraQuoteId_' + idx"
                >
                  <option value="">Paste a verbatim passage below…</option>
                  @for (q of store.selectableSourceQuotes(); track String(q['id'])) {
                    <option [value]="String(q['id'])">
                      {{ q['id'] }}@if (store.quoteLocLabel(q); as ql) { ({{ ql }})} — {{ store.truncate(String(q['text'] || ''), 72) }}
                    </option>
                  }
                </select>
              }
              @if (eq.quoteId) {
                <p class="ann-pop-quote prose">“{{ eq.text }}”</p>
              } @else {
                <textarea
                  [ngModel]="eq.text"
                  (ngModelChange)="store.setClaimDraftExtraQuoteText(idx, $event)"
                  [name]="'claimDraftExtraVerbatim_' + idx"
                  rows="2"
                  class="ann-pop-quote-in"
                  placeholder="Paste another verbatim passage from this source (or select text in the paper and click + Claim)…"
                ></textarea>
              }
            </div>
          }
          <div class="row">
            <button type="button" class="ghost sm" (click)="store.addClaimDraftExtraQuote()">
              + Add quotation
            </button>
          </div>
        }

        <div class="claim-kind-groups" role="group" aria-label="Claim kind">
          <div class="claim-pill-row">
            @for (opt of store.claimKindOptions(sel); track opt.kind) {
              <button
                type="button"
                class="claim-kind-pill"
                [class.active]="draft.kind === opt.kind"
                [title]="opt.hint"
                (click)="store.setClaimDraftKind(opt.kind)"
              >
                {{ opt.label }}
              </button>
            }
            <button
              type="button"
              class="claim-kind-pill claim-kind-add"
              [class.active]="store.addingCustomType()"
              (click)="store.toggleAddCustomType()"
            >
              + Custom type
            </button>
          </div>

          @if (store.addingCustomType()) {
            <lk-inline-custom-type-form
              fieldPrefix="claimCustomType"
              namePlaceholder="Name (e.g. Architecture)"
              descriptionPlaceholder="Description (e.g. Software or system architecture described in the paper)"
              submitLabel="Add"
              (created)="store.onClaimCustomTypeCreated($event)"
              (cancelled)="store.cancelAddCustomType()"
            />
          }
        </div>

        <span class="muted claim-quote-hint">{{ store.claimHint(draft.kind) }}</span>

        @if (draft.kind === 'profile') {
          <label class="field">
            <span class="label">PICOTS field</span>
            <select
              [ngModel]="draft.profileField"
              (ngModelChange)="store.setClaimDraftProfileField($event)"
              name="claimDraftProfileField"
              aria-label="PICOTS profile field"
            >
              @for (pf of store.picotsFields; track pf.key) {
                <option [value]="pf.key">{{ pf.label }}</option>
              }
            </select>
          </label>
        }

        @if ((draft.kind === 'finding' || draft.kind.startsWith('custom:')) && !store.isTranscript(sel) && store.activeAims(sel).length > 0) {
          <div class="claim-aim-picker">
            <span class="label">Paper’s own aim / RQ (optional)</span>
            <div class="claim-aim-list">
              @for (aim of store.activeAims(sel); track String(aim['id'])) {
                <label class="check-inline claim-aim-opt">
                  <input
                    type="checkbox"
                    [checked]="draft.paperRqIds.includes(String(aim['id']))"
                    (change)="store.toggleClaimDraftAim(String(aim['id']), $any($event.target).checked)"
                  />
                  <span>{{ aim['question'] }}</span>
                </label>
              }
            </div>
          </div>
        }

        <textarea
          #claimDraftTextarea
          [ngModel]="draft.statement"
          (ngModelChange)="store.setClaimDraftStatement($event)"
          name="claimDraftStmt"
          rows="3"
          class="ann-pop-textarea"
          [placeholder]="store.claimPlaceholder(draft.kind)"
          (keydown)="store.onClaimDraftKeydown($event, sel)"
        ></textarea>

        @if (store.claimDiscardConfirm()) {
          <div class="alert warn row between field-alert">
            <span>Unsaved text — press Esc again or click Discard.</span>
            <div class="row">
              <button type="button" class="ghost sm" (click)="store.claimDiscardConfirm.set(false)">Keep editing</button>
              <button type="button" class="danger sm" (click)="store.closeClaimDraft(true)">Discard</button>
            </div>
          </div>
        }

        <div class="row between ann-pop-foot">
          <button type="button" class="ghost sm" (click)="store.closeClaimDraft(true)">Cancel</button>
          <button type="button" class="primary sm" [disabled]="!store.canSubmitClaimDraft(draft)" (click)="store.submitClaimDraft(sel)">
            {{ store.savingClaimDraft() ? 'Saving…' : store.claimDraftActionLabel(draft.kind) }}
          </button>
        </div>
      </section>
    }
  `,
  styles: [`
    .claim-draft-popover {
      position: absolute;
      top: 3.8rem;
      right: 1rem;
      width: min(440px, calc(100% - 2rem));
      max-height: calc(100% - 4.5rem);
      overflow-y: auto;
      background: var(--surface);
      border: 1px solid var(--border);
      border-left: 4px solid var(--accent);
      border-radius: var(--radius);
      box-shadow: var(--shadow-md);
      padding: 0.75rem 0.85rem;
      z-index: 36;
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
    }
    .claim-quote-hint { font-size: 0.75rem; line-height: 1.4; }
    .claim-kind-groups { display: flex; flex-direction: column; gap: 0.35rem; }
    .claim-pill-row { display: flex; flex-wrap: wrap; gap: 0.25rem; }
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
    .claim-kind-pill:hover { border-color: var(--accent); color: var(--accent); }
    .claim-kind-pill.active { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); }
    .claim-kind-add { border-style: dashed; color: var(--muted); }
    .claim-kind-add.active { border-style: solid; }
    .claim-aim-picker {
      display: flex;
      flex-direction: column;
      gap: 0.3rem;
      padding: 0.4rem 0.5rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface-2);
    }
    .claim-aim-list { display: flex; flex-direction: column; gap: 0.25rem; max-height: 96px; overflow-y: auto; }
    .claim-aim-opt { align-items: flex-start; font-size: 0.78rem; line-height: 1.35; }
    .ann-pop-head { font-size: 0.84rem; }
    .ann-pop-quote {
      margin: 0;
      font-size: 0.82rem;
      line-height: 1.42;
      color: var(--muted);
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
    }
    .ann-pop-quote-in { width: 100%; min-height: 54px; font-size: 0.82rem; line-height: 1.42; resize: vertical; }
    .extra-quote-box {
      display: flex;
      flex-direction: column;
      gap: 0.3rem;
      padding: 0.45rem 0.55rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface-2);
    }
    .tiny-x { min-height: 20px; padding: 0 0.35rem; font-size: 0.75rem; }
    .ann-pop-textarea { width: 100%; min-height: 82px; font-size: 0.85rem; line-height: 1.5; resize: vertical; }
    .ann-pop-foot { padding-top: 0.25rem; border-top: 1px solid var(--border); }
    .field-alert { padding: 0.35rem 0.55rem; font-size: 0.78rem; margin: 0; }
  `],
})
export class PaperClaimPopoverComponent {
  readonly store = inject(PapersStore);
  readonly source = input.required<Record<string, unknown>>();
  readonly String = String;
  readonly claimDraftTextarea = viewChild<ElementRef<HTMLTextAreaElement>>('claimDraftTextarea');

  constructor() {
    let lastTick = 0;
    afterRenderEffect(() => {
      const tick = this.store.claimFocusTick();
      const open = Boolean(this.store.claimDraft());
      const ta = this.claimDraftTextarea()?.nativeElement;
      if (tick > 0 && tick !== lastTick && open && ta) {
        lastTick = tick;
        ta.focus();
        ta.setSelectionRange(ta.value.length, ta.value.length);
      }
    });
  }
}

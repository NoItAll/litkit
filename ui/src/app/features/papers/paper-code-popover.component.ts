import { Component, ElementRef, inject, input, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { PapersStore } from './papers.store';

@Component({
  selector: 'lk-paper-code-popover',
  standalone: true,
  imports: [FormsModule, RouterLink],
  template: `
    @let sel = source();
    @if (store.codeDraft(); as cd) {
      <section class="code-draft-popover" role="dialog" aria-label="Assign passage to codebook" (click)="$event.stopPropagation()">
        <div class="row between ann-pop-head">
          <div class="row">
            <strong>Code Passage</strong>
            @if (cd.lines && cd.lines.length > 0) {
              <span class="mono muted">l. {{ cd.lines[0] }}@if (cd.lines[1] && cd.lines[1] !== cd.lines[0]) {–{{ cd.lines[1] }}}</span>
            } @else if (cd.page) {
              <span class="mono muted">{{ store.formatRefPage(sel, cd.page) }}</span>
            }
            @if (cd.speaker) {
              <span class="chip">{{ cd.speaker }}</span>
            }
          </div>
          <button type="button" class="ghost sm" (click)="store.closeCodeDraft()" aria-label="Close code form">✕</button>
        </div>
        <p class="ann-pop-quote prose">“{{ cd.text }}”</p>

        @if (store.codebooks().length === 0) {
          <div class="row between">
            <span class="muted">No codebooks yet.</span>
            <a class="note-open-link" routerLink="/coding">Create codebook in Coding →</a>
          </div>
        } @else {
          <div class="code-draft-fields">
            <label class="field">
              <span class="label">Codebook</span>
              <select
                [ngModel]="cd.codebookSlug"
                (ngModelChange)="store.onCodeDraftCodebookChange($event)"
                name="cdBook"
              >
                @for (cb of store.codebooks(); track String(cb['id'])) {
                  <option [value]="String(cb['slug'])">{{ cb['title'] }}</option>
                }
              </select>
            </label>

            <div class="seg" role="group" aria-label="Code selection mode">
              <button type="button" [class.active]="cd.mode === 'existing'" (click)="store.setCodeDraftField('mode', 'existing')">Existing leaf code</button>
              <button type="button" [class.active]="cd.mode === 'new'" (click)="store.setCodeDraftField('mode', 'new')">+ New code (1–3 tiers)</button>
            </div>

            @if (cd.mode === 'existing') {
              @if (store.draftLeafCodes().length === 0) {
                <span class="muted claim-quote-hint">This codebook has no leaf codes yet — switch to “+ New code”.</span>
              } @else {
                <label class="field">
                  <span class="label">Leaf code (quotes attach strictly to leaf codes)</span>
                  <input
                    #codeFilterInput
                    type="search"
                    [ngModel]="store.codeFilter()"
                    (ngModelChange)="store.onCodeFilterChange($event)"
                    name="cdLeafFilter"
                    placeholder="Search codes… (Enter to assign)"
                    aria-label="Filter leaf codes"
                    (keydown)="store.onCodeFilterKeydown($event, sel)"
                  />
                </label>
                @if (store.filteredDraftLeafCodes().length === 0) {
                  <span class="muted claim-quote-hint">No codes match “{{ store.codeFilter().trim() }}”.</span>
                } @else {
                  <div class="code-picker-list" role="listbox" aria-label="Leaf codes">
                    @for (lf of store.filteredDraftLeafCodes(); track String(lf['id'])) {
                      <button
                        type="button"
                        role="option"
                        class="code-picker-opt"
                        [class.selected]="cd.codeId === String(lf['id'])"
                        [attr.aria-selected]="cd.codeId === String(lf['id'])"
                        (click)="store.setCodeDraftField('codeId', String(lf['id']))"
                      >
                        <span class="code-picker-path">{{ lf['path'] }}</span>
                        @if (lf['definition']) {
                          <span class="code-picker-def muted">{{ store.truncate(String(lf['definition']), 90) }}</span>
                        }
                      </button>
                    }
                  </div>
                }
                @if (store.selectedDraftLeafDef()) {
                  <span class="muted claim-quote-hint">Rule: {{ store.selectedDraftLeafDef() }}</span>
                }
              }
            } @else {
              <div class="tier-inputs">
                <input
                  type="text"
                  [ngModel]="cd.tier1"
                  (ngModelChange)="store.setCodeDraftField('tier1', $event)"
                  name="cdT1"
                  placeholder="Tier 1: Category (required)"
                />
                <input
                  type="text"
                  [ngModel]="cd.tier2"
                  (ngModelChange)="store.setCodeDraftField('tier2', $event)"
                  name="cdT2"
                  placeholder="Tier 2: Subcategory / Code (optional)"
                />
                <input
                  type="text"
                  [ngModel]="cd.tier3"
                  (ngModelChange)="store.setCodeDraftField('tier3', $event)"
                  name="cdT3"
                  placeholder="Tier 3: Sub-code (optional)"
                />
                <input
                  type="text"
                  [ngModel]="cd.definition"
                  (ngModelChange)="store.setCodeDraftField('definition', $event)"
                  name="cdDef"
                  placeholder="Coding rule / definition (optional)"
                />
              </div>
            }

            <input
              type="text"
              [ngModel]="cd.note"
              (ngModelChange)="store.setCodeDraftField('note', $event)"
              name="cdNote"
              placeholder="Coding memo / rationale (optional)…"
              (keydown)="store.onCodeDraftKeydown($event, sel)"
            />
          </div>

          <div class="row between ann-pop-foot">
            <button type="button" class="ghost sm" (click)="store.closeCodeDraft()">Cancel</button>
            <button
              type="button"
              class="primary sm"
              [disabled]="store.savingCodeDraft() || (cd.mode === 'existing' ? !cd.codeId : !cd.tier1.trim())"
              (click)="store.submitCodeDraft(sel)"
            >
              {{ store.savingCodeDraft() ? 'Saving…' : 'Assign Code' }}
            </button>
          </div>
        }
      </section>
    }
  `,
  styles: [`
    .code-draft-popover {
      position: absolute;
      top: 3.8rem;
      right: 1rem;
      width: min(520px, calc(100% - 2rem));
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
    .code-draft-fields { display: flex; flex-direction: column; gap: 0.45rem; }
    .tier-inputs { display: flex; flex-direction: column; gap: 0.35rem; }
    .claim-quote-hint { font-size: 0.75rem; line-height: 1.4; }
    .code-picker-list {
      max-height: 170px;
      overflow-y: auto;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface-2);
      padding: 0.2rem;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .code-picker-opt {
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: 0.1rem;
      width: 100%;
      min-height: 0;
      padding: 0.3rem 0.45rem;
      border: 1px solid transparent;
      border-radius: var(--radius-sm);
      background: transparent;
      text-align: left;
      white-space: normal;
    }
    .code-picker-opt:hover { background: var(--hover); }
    .code-picker-opt.selected { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); }
    .code-picker-path { font-size: 0.8rem; font-weight: 550; }
    .code-picker-def { font-size: 0.72rem; line-height: 1.3; }
    .ann-pop-foot { padding-top: 0.25rem; border-top: 1px solid var(--border); }
    .note-open-link { font-size: 0.77rem; font-weight: 550; white-space: nowrap; }
  `],
})
export class PaperCodePopoverComponent {
  readonly store = inject(PapersStore);
  readonly source = input.required<Record<string, unknown>>();
  readonly String = String;
  readonly codeFilterInput = viewChild<ElementRef<HTMLInputElement>>('codeFilterInput');

  focusFilter(): void {
    this.codeFilterInput()?.nativeElement.focus();
  }
}

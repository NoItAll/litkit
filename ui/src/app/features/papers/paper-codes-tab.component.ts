import { Component, inject, input } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { CheckBadgeComponent } from '../../shared/check-badge.component';
import { ModelPickerComponent } from '../../shared/model-picker.component';
import { OwnerBadgeComponent } from '../../shared/owner-badge.component';
import { PapersStore } from './papers.store';

@Component({
  selector: 'lk-paper-codes-tab',
  standalone: true,
  imports: [FormsModule, RouterLink, OwnerBadgeComponent, CheckBadgeComponent, ModelPickerComponent],
  template: `
    @let sel = source();
    <div class="panel-scroll">
      <div class="row between claims-head">
        <h3>Coded Passages ({{ store.activeSourceCodes().length }})</h3>
        <a class="note-open-link" routerLink="/coding">Open Coding →</a>
      </div>

      @if (store.codebooks().length > 0) {
        <div class="code-ai-box stack-xs">
          <div class="row">
            <select
              class="grow compact-sel"
              [ngModel]="store.readerAiCodebook()"
              (ngModelChange)="store.readerAiCodebook.set($event)"
              name="rAiCb"
              aria-label="Codebook for AI coding"
            >
              @for (cb of store.codebooks(); track String(cb['id'])) {
                <option [value]="String(cb['slug'])">{{ cb['title'] }}</option>
              }
            </select>
            <select
              class="compact-sel"
              [ngModel]="store.readerAiMode()"
              (ngModelChange)="store.readerAiMode.set($event)"
              name="rAiMode"
              aria-label="AI coding mode"
            >
              <option value="deductive">Deductive</option>
              <option value="style-guided">Style-guided</option>
              <option value="hybrid">Hybrid</option>
            </select>
            <button
              type="button"
              class="primary sm"
              [disabled]="!store.ws.online()"
              (click)="store.runSourceAiCode(sel)"
            >
              /code
            </button>
          </div>
          <div class="row between code-model-row">
            <span class="muted tiny-hint">Model (optional):</span>
            <lk-model-picker
              [model]="store.readerAiModel()"
              [disabled]="!store.ws.online()"
              (modelChange)="store.readerAiModel.set($event)"
            />
          </div>
        </div>
      }

      @if (store.sourceCodes().length === 0) {
        <div class="empty">
          Select text in this document and click <strong>+ Code</strong> to assign it to a leaf code, or run <span class="mono">/code</span> above.
        </div>
      } @else {
        <div class="ann-list">
          @for (ca of store.sourceCodes(); track String(ca['code_id']) + ':' + String(ca['quote_id'])) {
            <article class="ann-card">
              <div class="row between">
                <button
                  type="button"
                  class="link-btn mono page-jump"
                  (click)="store.jumpToCodeAssignment(ca)"
                >
                  {{ store.formatCodeLoc(ca) }}
                </button>
                <div class="row">
                  <lk-owner-badge
                    [owner]="String(ca['owner'] || 'agent')"
                    [originActor]="ca['origin_actor'] ? String(ca['origin_actor']) : null"
                    [originModel]="ca['origin_model'] ? String(ca['origin_model']) : null"
                  />
                  <lk-check-badge [state]="String(ca['check_state'] || 'unchecked')" />
                </div>
              </div>
              <div class="code-path-row">
                <span class="chip">{{ ca['codebook_title'] }}</span>
                <span class="code-path-lbl">{{ ca['path'] }}</span>
              </div>
              @if (ca['note']) {
                <div class="cov-note"><span class="muted">Memo:</span> {{ ca['note'] }}</div>
              }
              <p class="ann-quote lk-quote-box">“{{ ca['quote_text'] }}”</p>
              <div class="row ann-actions">
                @let codeKey = String(ca['code_id']) + ':' + String(ca['quote_id']);
                @if (ca['owner'] !== 'human' || ca['check_state'] !== 'checked') {
                  <button type="button" class="primary sm" (click)="store.checkReaderCode(ca, 'accept', sel)">✓ Approve</button>
                }
                @if (ca['check_state'] !== 'rejected') {
                  <button type="button" class="ghost sm" (click)="store.checkReaderCode(ca, 'reject', sel)">✗ Reject</button>
                }
                @if (store.confirmUnassignCodeKey() === codeKey) {
                  <button type="button" class="danger sm" (click)="store.unassignReaderCode(ca, sel)">Confirm unassign</button>
                  <button type="button" class="ghost sm" (click)="store.confirmUnassignCodeKey.set('')">Cancel</button>
                } @else {
                  <button type="button" class="ghost sm danger-text" (click)="store.confirmUnassignCodeKey.set(codeKey)">Unassign</button>
                }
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
    .claims-head { margin-bottom: 0.65rem; }
    .claims-head h3 { margin: 0; }
    .note-open-link { font-size: 0.77rem; font-weight: 550; white-space: nowrap; }
    .code-ai-box {
      padding: 0.45rem 0.55rem;
      margin-bottom: 0.65rem;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
    }
    .compact-sel { font-size: 0.78rem; }
    .code-model-row { gap: 0.45rem; flex-wrap: wrap; }
    .code-model-row lk-model-picker { flex: 1 1 140px; }
    .tiny-hint { font-size: 0.75rem; }
    .ann-list { display: flex; flex-direction: column; gap: 0.65rem; }
    .ann-card {
      padding: 0.65rem 0.75rem;
      border: 1px solid var(--border);
      border-left-width: 3px;
      border-radius: var(--radius-sm);
      background: var(--surface);
      display: flex;
      flex-direction: column;
      gap: 0.4rem;
    }
    .page-jump { font-size: 0.78rem; color: var(--accent); }
    .code-path-row { display: flex; align-items: center; gap: 0.35rem; flex-wrap: wrap; margin-bottom: 0.25rem; }
    .code-path-lbl { font-size: 0.8rem; font-weight: 600; color: var(--accent); }
    .ann-quote { margin: 0; }
    .cov-note { font-size: 0.84rem; line-height: 1.44; color: var(--text); }
    .ann-actions { gap: 0.3rem; padding-top: 0.2rem; border-top: 1px solid var(--border); }
  `],
})
export class PaperCodesTabComponent {
  readonly store = inject(PapersStore);
  readonly source = input.required<Record<string, unknown>>();
  readonly String = String;
}

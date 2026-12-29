import { Component, ElementRef, inject, input, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { CheckBadgeComponent } from '../../shared/check-badge.component';
import { OwnerBadgeComponent } from '../../shared/owner-badge.component';
import { PapersStore } from './papers.store';

@Component({
  selector: 'lk-paper-claims-tab',
  standalone: true,
  imports: [FormsModule, RouterLink, OwnerBadgeComponent, CheckBadgeComponent],
  template: `
    @let sel = source();
    <div class="panel-scroll">
      @if (!store.isTranscript(sel) || store.paperQuestions(sel).length > 0) {
        <section class="aims" #aimsSection>
          <div class="row between aims-head">
            <h3>Paper’s own aims / RQs</h3>
            @if (!store.isTranscript(sel)) {
              <button type="button" class="ghost sm" (click)="store.addingAim() ? store.addingAim.set(false) : store.openAddPaperAim()">
                {{ store.addingAim() ? 'Cancel' : '+ Add aim' }}
              </button>
            }
          </div>
          <p class="muted aim-sub">Questions or goals this paper states (distinct from your workspace RQs). Findings below can link to them.</p>
          @if (store.addingAim() && !store.isTranscript(sel)) {
            <form class="row picots-edit mb-xs" (ngSubmit)="store.addPaperAim(sel)">
              <input
                #newAimInput
                type="text"
                [(ngModel)]="store.newAimText"
                name="newAimText"
                class="grow"
                aria-label="Paper aim or research question"
                placeholder="What question or goal does this paper state?"
                (keydown.escape)="store.addingAim.set(false)"
              />
              <button type="submit" class="primary sm" [disabled]="!store.newAimText.trim() || store.savingAim()">
                {{ store.savingAim() ? 'Saving…' : 'Add' }}
              </button>
            </form>
          }
          @for (aim of store.paperQuestions(sel); track String(aim['id'])) {
            <div class="aim">
              <div class="row between">
                <p class="claim-stmt" [class.retracted]="aim['check_state'] === 'rejected'">{{ aim['question'] }}</p>
                <div class="row nowrap">
                  <lk-owner-badge
                    [owner]="String(aim['owner'] || 'agent')"
                    [originActor]="aim['origin_actor'] ? String(aim['origin_actor']) : null"
                    [originModel]="aim['origin_model'] ? String(aim['origin_model']) : null"
                  />
                  <lk-check-badge [state]="String(aim['check_state'] || 'unchecked')" />
                </div>
              </div>
              @if (aim['quote_text']) {
                <button type="button" class="claim-quote" title="Show in the text" (click)="store.jumpToQuote(sel, { page: aim['quote_page'], text: aim['quote_text'] })">
                  “{{ store.truncate(String(aim['quote_text']), 160) }}”
                  @if (aim['quote_page']) { <span class="mono muted"> · {{ store.formatRefPage(sel, Number(aim['quote_page'])) }}</span> }
                </button>
              } @else {
                <p class="muted aim-none">No passage recorded.{{ aim['owner'] === 'agent' ? ' Extract “Paper’s own aims / RQs” again to add it.' : '' }}</p>
              }
              <div class="row claim-actions">
                @if (aim['check_state'] !== 'checked') {
                  <button type="button" class="sm" (click)="store.checkAim(sel, String(aim['id']), 'accept')">✓ Approve</button>
                }
                @if (aim['check_state'] !== 'rejected') {
                  <button type="button" class="ghost sm" (click)="store.rejectingAimId.set(String(aim['id'])); store.rejectAimReason = ''">✗ Reject</button>
                }
              </div>
              @if (store.rejectingAimId() === String(aim['id'])) {
                <form class="row picots-edit" (ngSubmit)="store.checkAim(sel, String(aim['id']), 'reject')">
                  <input type="text" [(ngModel)]="store.rejectAimReason" name="rejAim" class="grow" placeholder="Rejection reason…" />
                  <button type="submit" class="danger sm" [disabled]="!store.rejectAimReason.trim()">Reject</button>
                  <button type="button" class="ghost sm" (click)="store.rejectingAimId.set('')">Cancel</button>
                </form>
              }
            </div>
          } @empty {
            <p class="muted">No paper aims recorded yet.</p>
          }
        </section>
      }

      <div class="row between claims-head">
        <h3>Claims ({{ store.sourceClaims().length }})</h3>
        <div class="row">
          @if (store.uncheckedClaimIds(); as ids) {
            @if (ids.length > 0) {
              <button type="button" class="primary sm" (click)="store.check.open(ids)">Check {{ ids.length }}</button>
            }
          }
          <button type="button" class="sm" (click)="store.runSourceVerify(sel, false)">Verify</button>
          <button type="button" class="sm" (click)="store.runSourceVerify(sel, true)">Blind audit</button>
        </div>
      </div>

      @if (store.sourceClaims().length === 0) {
        <div class="empty">No extracted claims yet. Click <strong>Extract…</strong> above to run <span class="mono">/read</span>.</div>
      } @else {
        <div class="claims-list">
          @for (it of store.sourceClaims(); track String(it['id'])) {
            <article class="claim-card">
              <div class="row between">
                <div class="row">
                  <span class="chip">{{ store.kindLabel(it, store.ws.customClaimTypes()) }}</span>
                  <lk-owner-badge
                    [owner]="String(it['owner'] || 'agent')"
                    [originActor]="it['origin_actor'] ? String(it['origin_actor']) : null"
                    [originModel]="it['origin_model'] ? String(it['origin_model']) : null"
                  />
                  <lk-check-badge
                    [state]="String(it['effective_check_state'] || it['check_state'] || 'unchecked')"
                    [retracted]="Boolean(it['retracted'])"
                  />
                </div>
                <button type="button" class="ghost sm" (click)="store.citeModal.openItem(String(it['id']))">Inspect</button>
              </div>

              <p class="claim-stmt" [class.retracted]="Boolean(it['retracted'])">{{ it['statement'] }}</p>

              @for (obj of store.openObjections(it); track $index) {
                <p class="claim-objection">⚠ {{ obj['who'] }}: {{ obj['why'] }}</p>
              }

              @for (c of store.critiquesOf(it); track String(c['id'])) {
                <p class="critique">Critique ({{ c['owner'] === 'human' ? 'yours' : 'AI' }}): {{ c['note'] }}</p>
              }

              @for (q of store.claimQuotes(it); track String(q['id'])) {
                <div class="claim-quote-row">
                  <button type="button" class="claim-quote" title="Show in the text" (click)="store.jumpToQuote(sel, q)">
                    “{{ store.truncate(String(q['text'] || ''), 160) }}”
                    @if (store.quoteLocLabel(q); as qLoc) { <span class="mono muted"> · {{ qLoc }}</span> }
                  </button>
                  @if (store.canRemoveQuoteFromClaim(it, q)) {
                    <button
                      type="button"
                      class="ghost sm quote-rm-btn"
                      title="Remove this quotation from claim"
                      aria-label="Remove quotation"
                      (click)="store.removeQuoteFromExistingClaim(sel, it, String(q['id']))"
                    >
                      ✕
                    </button>
                  }
                </div>
              }

              @if (store.addingQuoteForClaimId() === String(it['id'])) {
                <form class="add-quote-form" (ngSubmit)="store.addQuoteToExistingClaim(sel, it)">
                  @if (store.availableQuotesForClaim(it).length > 0) {
                    <select [(ngModel)]="store.addClaimQuoteId" [name]="'addClaimQId_' + it['id']" aria-label="Select existing quote">
                      <option value="">Or paste a verbatim passage below…</option>
                      @for (q of store.availableQuotesForClaim(it); track String(q['id'])) {
                        <option [value]="String(q['id'])">
                          {{ q['id'] }}@if (store.quoteLocLabel(q); as ql) { ({{ ql }})} — {{ store.truncate(String(q['text'] || ''), 72) }}
                        </option>
                      }
                    </select>
                  }
                  @if (!store.addClaimQuoteId) {
                    <textarea
                      [(ngModel)]="store.addClaimQuoteText"
                      [name]="'addClaimQTxt_' + it['id']"
                      rows="2"
                      placeholder="Paste an exact verbatim passage from this source…"
                    ></textarea>
                  }
                  <div class="row">
                    <button
                      type="submit"
                      class="primary sm"
                      [disabled]="(!store.addClaimQuoteId && !store.addClaimQuoteText.trim()) || store.savingClaimQuote()"
                    >
                      {{ store.savingClaimQuote() ? 'Saving…' : 'Add quotation' }}
                    </button>
                    <button type="button" class="ghost sm" (click)="store.closeAddQuoteToClaim()">Cancel</button>
                  </div>
                </form>
              }

              @if (it['kind'] === 'finding' && !store.isTranscript(sel)) {
                <div class="aim-links">
                  @for (aim of store.paperQuestions(it); track String(aim['id'])) {
                    <span class="aim-link">
                      Paper aim: {{ aim['question'] }}
                      <button type="button" class="ghost sm" title="Remove this link" aria-label="Remove link to this paper aim" (click)="store.setAimLinks(sel, it, String(aim['id']), false)">✕</button>
                    </span>
                  } @empty {
                    @if (store.activeAims(sel).length === 0) {
                      <span class="muted">
                        No paper aims recorded yet —
                        <button type="button" class="link-btn" (click)="store.openAddPaperAim()">+ Add paper aim</button>
                      </span>
                    } @else {
                      <span class="muted">No paper aim linked</span>
                    }
                  }
                  @if (store.unlinkedAims(sel, it).length > 0) {
                    <select #aimPick aria-label="Link this finding to a paper aim" (change)="store.setAimLinks(sel, it, aimPick.value, true); aimPick.value = ''">
                      <option value="">+ Link paper aim…</option>
                      @for (aim of store.unlinkedAims(sel, it); track String(aim['id'])) {
                        <option [value]="String(aim['id'])">{{ aim['question'] }}</option>
                      }
                    </select>
                  }
                </div>
              }

              <div class="row claim-actions">
                @if (it['owner'] !== 'human' || String(it['effective_check_state'] || it['check_state']) !== 'checked') {
                  <button type="button" class="primary sm" (click)="store.approveClaim(it)">
                    {{ store.openObjections(it).length > 0 ? '✓ Approve anyway' : '✓ Approve' }}
                  </button>
                }
                <button
                  type="button"
                  class="ghost sm"
                  (click)="store.addingQuoteForClaimId() === String(it['id']) ? store.closeAddQuoteToClaim() : store.openAddQuoteToClaim(String(it['id']))"
                >
                  + Quote
                </button>
                <button type="button" class="ghost sm" (click)="store.startRejectClaim(String(it['id']))">✗ Reject</button>
              </div>

              @if (store.rejectingClaimId() === String(it['id'])) {
                <form class="row picots-edit" (ngSubmit)="store.confirmRejectClaim(String(it['id']))">
                  <input type="text" [(ngModel)]="store.rejectClaimReason" name="rejClaim" class="grow" placeholder="Rejection reason…" />
                  <button type="submit" class="danger sm" [disabled]="!store.rejectClaimReason.trim()">Reject</button>
                  <button type="button" class="ghost sm" (click)="store.rejectingClaimId.set('')">Cancel</button>
                </form>
              }
            </article>
          }
        </div>
      }

      @if (store.sourceMethods().length > 0) {
        <div class="sub-section methods">
          <h3>Methods ({{ store.sourceMethods().length }})</h3>
          @for (m of store.sourceMethods(); track String(m['id'])) {
            <h4><a routerLink="/knowledge/methods" title="All papers that use it">{{ m['name'] }}</a></h4>
            @if (m['description']) { <p class="muted mb-0">{{ m['description'] }}</p> }
            @for (q of store.passagesOf(m); track String(q['id'])) {
              <button type="button" class="claim-quote" title="Show in the text" (click)="store.jumpToQuote(sel, q)">
                “{{ store.truncate(String(q['text'] || ''), 240) }}”
                <lk-check-badge [state]="String(q['check_state'] || 'unchecked')" />
              </button>
            }
          }
        </div>
      }

      @if (store.passageGroups().length > 0) {
        <div class="sub-section passages">
          <h3>Extracted Passages</h3>
          @for (g of store.passageGroups(); track g.label) {
            <h4>{{ g.label }} ({{ g.quotes.length }})</h4>
            @for (q of g.quotes; track String(q['id'])) {
              <button type="button" class="claim-quote" title="Show in the text" (click)="store.jumpToQuote(sel, q)">
                @if (q['note']) { <strong>{{ q['note'] }}: </strong> }
                “{{ store.truncate(String(q['text'] || ''), 240) }}”
                <span class="mono muted">
                  @if (q['page']) { · {{ store.formatRefPage(sel, Number(q['page'])) }} }
                  · {{ q['owner'] === 'human' ? 'you' : 'AI' }}
                </span>
                <lk-check-badge [state]="String(q['check_state'] || 'unchecked')" />
              </button>
              @if (q['check_state'] !== 'checked') {
                <div class="row claim-actions">
                  <button type="button" class="ghost sm" (click)="store.checkPassage(sel, String(q['id']), 'accept')">✓ Approve</button>
                  <button type="button" class="ghost sm" (click)="store.checkPassage(sel, String(q['id']), 'reject')">✗ Reject</button>
                </div>
              }
            }
          }
        </div>
      }

      <div class="sub-section">
        <h3>Figures &amp; Tables ({{ store.sourceFigures(sel).length }})</h3>
        @if (store.sourceFigures(sel).length === 0) {
          <p class="muted">No extracted figures or tables.</p>
        } @else {
          <div class="fig-list">
            @for (fig of store.sourceFigures(sel); track String(fig['fig_id'])) {
              <button
                type="button"
                class="fig-card fig-card-btn"
                [disabled]="!fig['page']"
                (click)="store.jumpToFigure(fig)"
                [title]="fig['page'] ? 'Jump to ' + store.formatRefPage(sel, Number(fig['page'])) : 'No page number available'"
              >
                <div class="row between fig-card-top">
                  <div class="row">
                    <span class="chip">{{ fig['kind'] }}</span>
                    <strong>{{ fig['label'] || fig['fig_id'] }}</strong>
                  </div>
                  @if (fig['page']) {
                    <span class="mono page-jump">{{ store.formatRefPage(sel, Number(fig['page'])) }} →</span>
                  }
                </div>
                @if (fig['caption']) { <p class="fig-caption muted">{{ fig['caption'] }}</p> }
                @if (fig['ai_description']) { <p class="fig-caption">AI description (lead only): {{ fig['ai_description'] }}</p> }
              </button>
            }
          </div>
        }
      </div>
    </div>
  `,
  styles: [`
    :host { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; }
    .panel-scroll { position: relative; flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 0.9rem 1rem 1.5rem; }
    .sub-section { margin-top: 1.15rem; padding-top: 0.85rem; border-top: 1px solid var(--border); }
    .aims { margin-bottom: 1.15rem; padding-bottom: 0.85rem; border-bottom: 1px solid var(--border); }
    .aims-head { margin-bottom: 0.2rem; }
    .aims h3 { margin: 0; }
    .aim-sub { margin: 0 0 0.45rem; font-size: 0.77rem; line-height: 1.4; }
    .aim { display: flex; flex-direction: column; gap: 0.35rem; padding: 0.45rem 0; }
    .aim-none { margin: 0; font-size: 0.8rem; }
    .aim-links { display: flex; flex-direction: column; align-items: flex-start; gap: 0.25rem; font-size: 0.8rem; }
    .aim-links select { max-width: 100%; font-size: 0.8rem; }
    .passages h4 { margin: 0.75rem 0 0.35rem; font-size: 0.82rem; }
    .passages .claim-quote { margin-bottom: 0.4rem; }
    .picots-edit { gap: 0.35rem; margin-top: 0.2rem; }
    .claims-head { margin-bottom: 0.65rem; }
    .claims-head h3 { margin: 0; }
    .claims-list { display: flex; flex-direction: column; gap: 0.65rem; }
    .claim-card {
      padding: 0.65rem 0.75rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface);
      display: flex;
      flex-direction: column;
      gap: 0.4rem;
    }
    .claim-stmt { margin: 0; font-size: 0.88rem; font-weight: 520; line-height: 1.45; }
    .claim-quote {
      display: block;
      width: 100%;
      padding: 0.35rem 0.55rem;
      border: 0;
      border-left: 2px solid var(--border-strong);
      border-radius: 0 4px 4px 0;
      background: var(--surface-2);
      font-family: var(--font-read);
      font-size: 0.82rem;
      font-weight: 400;
      text-align: left;
      white-space: normal;
    }
    .claim-quote-row { display: flex; align-items: flex-start; gap: 0.25rem; }
    .claim-quote-row .claim-quote { flex: 1 1 auto; min-width: 0; }
    .quote-rm-btn { flex: 0 0 auto; min-height: 22px; padding: 0 0.35rem; font-size: 0.72rem; color: var(--muted); }
    .quote-rm-btn:hover { color: var(--danger-fg); background: var(--danger-bg); }
    .add-quote-form {
      display: flex;
      flex-direction: column;
      gap: 0.35rem;
      padding: 0.45rem 0.55rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface-2);
    }
    .add-quote-form textarea { width: 100%; font-size: 0.8rem; resize: vertical; }
    .claim-actions { gap: 0.3rem; }
    .claim-objection {
      margin: 0;
      padding: 0.35rem 0.55rem;
      border-radius: var(--radius-sm);
      background: var(--warn-bg);
      color: var(--warn-fg);
      font-size: 0.8rem;
    }
    .fig-list { display: flex; flex-direction: column; gap: 0.5rem; }
    .fig-card { padding: 0.55rem 0.7rem; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface-2); }
    .fig-card-btn { display: flex; flex-direction: column; align-items: stretch; gap: 0.25rem; width: 100%; text-align: left; white-space: normal; font-weight: 400; cursor: pointer; }
    .fig-card-btn:hover:not(:disabled) { border-color: var(--accent); background: var(--hover); }
    .fig-card-top { width: 100%; }
    .fig-caption { margin: 0; font-size: 0.82rem; }
    .page-jump { font-size: 0.78rem; color: var(--accent); }
  `],
})
export class PaperClaimsTabComponent {
  readonly store = inject(PapersStore);
  readonly source = input.required<Record<string, unknown>>();
  readonly String = String;
  readonly Number = Number;
  readonly Boolean = Boolean;

  readonly aimsSection = viewChild<ElementRef<HTMLElement>>('aimsSection');
  readonly newAimInput = viewChild<ElementRef<HTMLInputElement>>('newAimInput');

  focusNewAim(): void {
    this.aimsSection()?.nativeElement.scrollIntoView({ block: 'nearest' });
    this.newAimInput()?.nativeElement.focus();
  }
}

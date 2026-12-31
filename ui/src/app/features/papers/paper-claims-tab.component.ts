import { NgTemplateOutlet } from '@angular/common';
import { Component, ElementRef, afterRenderEffect, computed, effect, inject, input, signal, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { CheckBadgeComponent } from '../../shared/check-badge.component';
import { OwnerBadgeComponent } from '../../shared/owner-badge.component';
import { SubtabBarComponent, type SubtabItem } from '../../shared/subtab-bar.component';
import { isSynthesizedItem } from '../../core/ui-utils';
import { matchesClaimKindFilter } from '../knowledge/knowledge-helpers';
import {
  PASSAGE_GROUPS,
  buildSourceClaimsSubtabs,
  passagesForGroupMatch,
} from './papers-helpers';
import { PapersStore } from './papers.store';

const PASSAGE_SUBTAB_IDS = new Set(PASSAGE_GROUPS.map((g) => g.match));

@Component({
  selector: 'lk-paper-claims-tab',
  standalone: true,
  imports: [NgTemplateOutlet, FormsModule, RouterLink, OwnerBadgeComponent, CheckBadgeComponent, SubtabBarComponent],
  template: `
    @let sel = source();
    @let active = activeSubtab();
    <div class="panel-scroll">
      <div class="claims-top-bar">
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
        <lk-subtab-bar
          [tabs]="subtabs()"
          [activeId]="active"
          ariaLabel="Claim types"
          (activeIdChange)="store.claimsSubtab.set($event)"
        />
      </div>

      @if (active === 'all') {
        @if (isAllEmpty()) {
          <div class="empty">
            No extracted claims yet. Click <strong>Extract…</strong> above to run <span class="mono">/read</span>, or select text in the document to create one.
          </div>
        } @else {
          @if (store.paperQuestions(sel).length > 0) {
            <section class="sub-block aims" #aimsSection>
              <div class="row between aims-head">
                <h3>Paper’s own aims / RQs ({{ store.paperQuestions(sel).length }})</h3>
                @if (!store.isTranscript(sel)) {
                  <button type="button" class="ghost sm" (click)="store.openAddPaperAim()">+ Add aim</button>
                }
              </div>
              <div class="claims-list">
                @for (aim of store.paperQuestions(sel); track String(aim['id'])) {
                  <ng-container [ngTemplateOutlet]="aimCard" [ngTemplateOutletContext]="{ aim, sel }" />
                }
              </div>
            </section>
          }

          @if (store.sourceClaims().length > 0) {
            <section class="sub-block">
              <div class="claims-list">
                @for (it of store.sourceClaims(); track String(it['id'])) {
                  <ng-container [ngTemplateOutlet]="claimCard" [ngTemplateOutletContext]="{ it, sel }" />
                }
              </div>
            </section>
          }

          @if (store.sourceMethods().length > 0) {
            <section class="sub-section methods">
              <h3>Methods ({{ store.sourceMethods().length }})</h3>
              <div class="claims-list">
                @for (m of store.sourceMethods(); track String(m['id'])) {
                  <ng-container [ngTemplateOutlet]="methodCard" [ngTemplateOutletContext]="{ m, sel }" />
                }
              </div>
            </section>
          }

          @if (store.passageGroups().length > 0) {
            <section class="sub-section passages">
              <h3>Extracted Passages</h3>
              @for (g of store.passageGroups(); track g.label) {
                <h4 class="passage-group-head">{{ g.label }} ({{ g.quotes.length }})</h4>
                <div class="claims-list">
                  @for (q of g.quotes; track String(q['id'])) {
                    <ng-container [ngTemplateOutlet]="passageCard" [ngTemplateOutletContext]="{ q, sel }" />
                  }
                </div>
              }
            </section>
          }

          @if (store.sourceFigures(sel).length > 0) {
            <section class="sub-section">
              <div class="row between fig-sec-head">
                <h3>Figures &amp; Tables ({{ store.sourceFigures(sel).length }})</h3>
                @if (hasFigureEntries()) {
                  <button
                    type="button"
                    class="sm"
                    [disabled]="store.describingFigures() || !store.ws.online()"
                    (click)="store.describeFigures(sel)"
                    title="Send extracted PDF figure images to your configured LLM to generate lead-only descriptions (never quotable evidence)"
                  >
                    {{ store.describingFigures() && !store.describingFigId() ? 'Describing…' : 'Describe images' }}
                  </button>
                }
              </div>
              <div class="fig-list">
                @for (fig of store.sourceFigures(sel); track String(fig['fig_id'])) {
                  <ng-container [ngTemplateOutlet]="figureCard" [ngTemplateOutletContext]="{ fig, sel }" />
                }
              </div>
            </section>
          }
        }
      } @else if (active === 'paper_rqs') {
        <section class="aims" #aimsSection>
          <div class="row between aims-head">
            <h3>Paper’s own aims / RQs</h3>
            @if (!store.isTranscript(sel)) {
              <button type="button" class="ghost sm" (click)="store.addingAim() ? store.addingAim.set(false) : store.openAddPaperAim()">
                {{ store.addingAim() ? 'Cancel' : '+ Add aim' }}
              </button>
            }
          </div>
          <p class="muted aim-sub">Questions or goals this paper states (distinct from your workspace RQs). Findings can link to them.</p>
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
          @if (store.paperQuestions(sel).length === 0) {
            <div class="empty">No paper aims recorded yet.</div>
          } @else {
            <div class="claims-list">
              @for (aim of store.paperQuestions(sel); track String(aim['id'])) {
                <ng-container [ngTemplateOutlet]="aimCard" [ngTemplateOutletContext]="{ aim, sel }" />
              }
            </div>
          }
        </section>
      } @else if (active === 'method') {
        <section class="methods">
          @if (store.sourceMethods().length === 0) {
            <div class="empty">No methods recorded yet. Click <strong>Extract…</strong> or select text to create one.</div>
          } @else {
            <div class="claims-list">
              @for (m of store.sourceMethods(); track String(m['id'])) {
                <ng-container [ngTemplateOutlet]="methodCard" [ngTemplateOutletContext]="{ m, sel }" />
              }
            </div>
          }
        </section>
      } @else if (isPassageSubtab(active)) {
        @let pQuotes = activePassageQuotes();
        @if (pQuotes.length === 0) {
          <div class="empty">No {{ activeSubtabLabel() }} passages yet. Click <strong>Extract…</strong> or select text to create one.</div>
        } @else {
          <div class="claims-list">
            @for (q of pQuotes; track String(q['id'])) {
              <ng-container [ngTemplateOutlet]="passageCard" [ngTemplateOutletContext]="{ q, sel }" />
            }
          </div>
        }
      } @else if (active === 'figures') {
        <section>
          <div class="row between fig-sec-head">
            <h3>Figures &amp; Tables ({{ store.sourceFigures(sel).length }})</h3>
            @if (hasFigureEntries()) {
              <button
                type="button"
                class="sm"
                [disabled]="store.describingFigures() || !store.ws.online()"
                (click)="store.describeFigures(sel)"
                title="Send extracted PDF figure images to your configured LLM to generate lead-only descriptions (never quotable evidence)"
              >
                {{ store.describingFigures() && !store.describingFigId() ? 'Describing…' : 'Describe images' }}
              </button>
            }
          </div>
          @if (store.sourceFigures(sel).length === 0) {
            <div class="empty">No extracted figures or tables.</div>
          } @else {
            <div class="fig-list">
              @for (fig of store.sourceFigures(sel); track String(fig['fig_id'])) {
                <ng-container [ngTemplateOutlet]="figureCard" [ngTemplateOutletContext]="{ fig, sel }" />
              }
            </div>
          }
        </section>
      } @else {
        @let list = filteredClaims();
        @if (list.length === 0) {
          <div class="empty">
            No {{ activeSubtabLabel() }} claims yet. Click <strong>Extract…</strong> or select text to create one.
          </div>
        } @else {
          <div class="claims-list">
            @for (it of list; track String(it['id'])) {
              <ng-container [ngTemplateOutlet]="claimCard" [ngTemplateOutletContext]="{ it, sel }" />
            }
          </div>
        }
      }
    </div>

    <ng-template #aimCard let-aim="aim" let-sel="sel">
      <article class="claim-card">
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
          <button type="button" class="claim-quote lk-quote-box lk-quote-box-btn" title="Show in the text" (click)="store.jumpToQuote(sel, { page: aim['quote_page'], text: aim['quote_text'] })">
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
      </article>
    </ng-template>

    <ng-template #claimCard let-it="it" let-sel="sel">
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
            <button type="button" class="claim-quote lk-quote-box lk-quote-box-btn" title="Show in the text" (click)="store.jumpToQuote(sel, q)">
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
    </ng-template>

    <ng-template #methodCard let-m="m" let-sel="sel">
      <article class="claim-card">
        <h4 class="method-title"><a routerLink="/knowledge/methods" title="All papers that use it">{{ m['name'] }}</a></h4>
        @if (m['description']) { <p class="method-desc mb-0">{{ m['description'] }}</p> }
        @for (q of store.passagesOf(m); track String(q['id'])) {
          <button type="button" class="claim-quote lk-quote-box lk-quote-box-btn" title="Show in the text" (click)="store.jumpToQuote(sel, q)">
            “{{ store.truncate(String(q['text'] || ''), 240) }}”
            <lk-check-badge [state]="String(q['check_state'] || 'unchecked')" />
          </button>
        }
      </article>
    </ng-template>

    <ng-template #passageCard let-q="q" let-sel="sel">
      <article class="claim-card">
        <div class="row between">
          <div class="row">
            <lk-owner-badge
              [owner]="String(q['owner'] || 'agent')"
              [originActor]="q['origin_actor'] ? String(q['origin_actor']) : null"
              [originModel]="q['origin_model'] ? String(q['origin_model']) : null"
            />
            <lk-check-badge [state]="String(q['check_state'] || 'unchecked')" />
          </div>
          @if (q['page']) {
            <span class="mono muted passage-loc">{{ store.formatRefPage(sel, Number(q['page'])) }}</span>
          }
        </div>
        @if (q['note']) {
          <p class="claim-stmt">{{ q['note'] }}</p>
        }
        <button type="button" class="claim-quote lk-quote-box lk-quote-box-btn" title="Show in the text" (click)="store.jumpToQuote(sel, q)">
          “{{ store.truncate(String(q['text'] || ''), 240) }}”
          @if (store.quoteLocLabel(q); as qLoc) { <span class="mono muted"> · {{ qLoc }}</span> }
        </button>
        @if (q['check_state'] !== 'checked') {
          <div class="row claim-actions">
            <button type="button" class="ghost sm" (click)="store.checkPassage(sel, String(q['id']), 'accept')">✓ Approve</button>
            <button type="button" class="ghost sm" (click)="store.checkPassage(sel, String(q['id']), 'reject')">✗ Reject</button>
          </div>
        }
      </article>
    </ng-template>

    <ng-template #figureCard let-fig="fig" let-sel="sel">
      @if (fig['kind'] === 'figure' && fig['image_path']) {
        <article class="fig-card">
          <div class="row between fig-card-top">
            <div class="row">
              <span class="chip">{{ fig['kind'] }}</span>
              @if (fig['page']) {
                <button
                  type="button"
                  class="link-btn"
                  (click)="store.jumpToFigure(fig)"
                  [title]="'Jump to ' + store.formatRefPage(sel, Number(fig['page']))"
                >
                  {{ fig['label'] || fig['fig_id'] }}
                </button>
              } @else {
                <strong>{{ fig['label'] || fig['fig_id'] }}</strong>
              }
            </div>
            <div class="row nowrap">
              <button
                type="button"
                class="ghost sm"
                [disabled]="store.describingFigures() || !store.ws.online()"
                (click)="store.describeFigures(sel, String(fig['fig_id']), Boolean(fig['ai_description']))"
              >
                {{ store.describingFigId() === String(fig['fig_id']) ? 'Describing…' : (fig['ai_description'] ? 'Re-describe' : 'Describe') }}
              </button>
              @if (fig['page']) {
                <button
                  type="button"
                  class="link-btn mono page-jump"
                  (click)="store.jumpToFigure(fig)"
                  [title]="'Jump to ' + store.formatRefPage(sel, Number(fig['page']))"
                >
                  {{ store.formatRefPage(sel, Number(fig['page'])) }} →
                </button>
              }
            </div>
          </div>
          @if (showFigureImage(fig)) {
            <img
              class="fig-thumb"
              [src]="figureImageUrl(sel, fig)"
              [alt]="String(fig['label'] || fig['fig_id'])"
              loading="lazy"
              (error)="markFigImgFailed(String(fig['fig_id'] ?? ''))"
            />
          }
          @if (fig['caption']) { <p class="fig-caption muted">{{ fig['caption'] }}</p> }
          @if (fig['ai_description']) {
            <div class="fig-ai-desc">
              <span class="fig-ai-lbl">AI image description (lead only)</span>
              <p class="fig-caption">{{ fig['ai_description'] }}</p>
            </div>
          }
        </article>
      } @else {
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
          @if (fig['ai_description']) {
            <div class="fig-ai-desc">
              <span class="fig-ai-lbl">AI image description (lead only)</span>
              <p class="fig-caption">{{ fig['ai_description'] }}</p>
            </div>
          }
        </button>
      }
    </ng-template>
  `,
  styles: [`
    :host { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; }
    .panel-scroll { position: relative; flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 0.9rem 1rem 1.5rem; }
    .claims-top-bar {
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
      margin-bottom: 0.85rem;
      padding-bottom: 0.7rem;
      border-bottom: 1px solid var(--border);
    }
    .claims-head h3 { margin: 0; }
    .sub-block { margin-bottom: 1rem; }
    .sub-section { margin-top: 1.05rem; padding-top: 0.85rem; border-top: 1px solid var(--border); }
    .aims-head { margin-bottom: 0.35rem; }
    .aims-head h3 { margin: 0; }
    .aim-sub { margin: 0 0 0.5rem; font-size: 0.77rem; line-height: 1.4; }
    .aim-none { margin: 0; font-size: 0.8rem; }
    .aim-links { display: flex; flex-direction: column; align-items: flex-start; gap: 0.25rem; font-size: 0.8rem; }
    .aim-links select { max-width: 100%; font-size: 0.8rem; }
    .method-title { margin: 0; font-size: 0.9rem; font-weight: 600; }
    .method-desc { font-size: 0.84rem; line-height: 1.45; color: var(--text); }
    .passage-group-head { margin: 0.75rem 0 0.4rem; font-size: 0.82rem; color: var(--muted); }
    .passage-loc { font-size: 0.76rem; }
    .picots-edit { gap: 0.35rem; margin-top: 0.2rem; }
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
    .claim-stmt { margin: 0; font-size: 0.88rem; font-weight: 520; line-height: 1.45; color: var(--text); }
    .claim-quote-row { display: flex; align-items: flex-start; gap: 0.25rem; }
    .claim-quote-row .lk-quote-box-btn { flex: 1 1 auto; min-width: 0; }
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
    .fig-sec-head { margin-bottom: 0.5rem; }
    .fig-sec-head h3 { margin: 0; }
    .fig-list { display: flex; flex-direction: column; gap: 0.55rem; }
    .fig-card {
      padding: 0.6rem 0.75rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface);
      display: flex;
      flex-direction: column;
      align-items: stretch;
      gap: 0.4rem;
    }
    .fig-card-btn { width: 100%; text-align: left; white-space: normal; font-weight: 400; cursor: pointer; }
    .fig-card-btn:hover:not(:disabled) { border-color: var(--accent); background: var(--hover); }
    .fig-card-top { width: 100%; }
    .fig-thumb {
      display: block;
      max-width: 100%;
      max-height: 220px;
      width: auto;
      height: auto;
      object-fit: contain;
      border: 1px solid var(--border);
      border-radius: 4px;
      background: #ffffff;
    }
    .fig-caption { margin: 0; font-size: 0.82rem; line-height: 1.44; }
    .fig-ai-desc {
      padding: 0.42rem 0.58rem;
      border-left: 2px solid var(--stale-fg);
      border-radius: 0 4px 4px 0;
      background: color-mix(in srgb, var(--stale-bg) 45%, var(--surface));
      display: flex;
      flex-direction: column;
      gap: 0.16rem;
    }
    .fig-ai-lbl {
      font-size: 0.7rem;
      font-weight: 650;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--stale-fg);
    }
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
  readonly failedFigImgIds = signal<ReadonlySet<string>>(new Set());

  constructor() {
    let lastSourceId = '';
    effect(() => {
      const sid = String(this.source()['id'] ?? '');
      if (sid !== lastSourceId) {
        lastSourceId = sid;
        this.failedFigImgIds.set(new Set());
      }
    });

    let lastAimTick = 0;
    afterRenderEffect(() => {
      const tick = this.store.newAimFocusTick();
      const adding = this.store.addingAim();
      const inputEl = this.newAimInput()?.nativeElement;
      if (tick > 0 && tick !== lastAimTick && adding && inputEl) {
        lastAimTick = tick;
        this.aimsSection()?.nativeElement.scrollIntoView({ block: 'nearest' });
        inputEl.focus();
      }
    });
  }

  readonly subtabs = computed<SubtabItem[]>(() => {
    const sel = this.source();
    return buildSourceClaimsSubtabs({
      isTranscript: this.store.isTranscript(sel),
      claims: this.store.sourceClaims(),
      aims: this.store.paperQuestions(sel),
      methods: this.store.sourceMethods(),
      quotes: this.store.sourceQuotes(),
      figures: this.store.sourceFigures(sel),
      customClaimTypes: this.store.ws.customClaimTypes(),
    });
  });

  readonly activeSubtab = computed<string>(() => {
    const cur = this.store.claimsSubtab();
    return this.subtabs().some((t) => t.id === cur) ? cur : 'all';
  });

  readonly activeSubtabLabel = computed<string>(() => {
    const id = this.activeSubtab();
    return this.subtabs().find((t) => t.id === id)?.label ?? id;
  });

  readonly isAllEmpty = computed<boolean>(() => {
    const sel = this.source();
    return (
      this.store.sourceClaims().length === 0 &&
      this.store.paperQuestions(sel).length === 0 &&
      this.store.sourceMethods().length === 0 &&
      this.store.passageGroups().length === 0 &&
      this.store.sourceFigures(sel).length === 0
    );
  });

  readonly filteredClaims = computed<Record<string, unknown>[]>(() => {
    const active = this.activeSubtab();
    return this.store.sourceClaims().filter((it) => {
      if (active === 'finding' && isSynthesizedItem(it)) return false;
      return matchesClaimKindFilter(it, active);
    });
  });

  readonly activePassageQuotes = computed<Record<string, unknown>[]>(() => {
    const active = this.activeSubtab();
    if (PASSAGE_SUBTAB_IDS.has(active)) {
      return passagesForGroupMatch(this.store.sourceQuotes(), active);
    }
    if (active.startsWith('passage:')) {
      return passagesForGroupMatch(this.store.sourceQuotes(), active.slice('passage:'.length));
    }
    return [];
  });

  readonly hasFigureEntries = computed<boolean>(() =>
    this.store.sourceFigures(this.source()).some((f) => String(f['kind'] ?? '') === 'figure' && Boolean(f['image_path'])),
  );

  isPassageSubtab(id: string): boolean {
    return PASSAGE_SUBTAB_IDS.has(id) || id.startsWith('passage:');
  }

  markFigImgFailed(figId: string): void {
    if (!figId) return;
    this.failedFigImgIds.update((prev) => {
      if (prev.has(figId)) return prev;
      const next = new Set(prev);
      next.add(figId);
      return next;
    });
  }

  showFigureImage(fig: Record<string, unknown>): boolean {
    const fid = String(fig['fig_id'] ?? '');
    return Boolean(fig['image_path']) && !this.failedFigImgIds().has(fid);
  }

  figureImageUrl(sel: Record<string, unknown>, fig: Record<string, unknown>): string {
    return `/api/sources/${encodeURIComponent(String(sel['id'] ?? ''))}/figures/${encodeURIComponent(String(fig['fig_id'] ?? ''))}.png`;
  }
}

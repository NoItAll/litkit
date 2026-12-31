import { Component, ElementRef, input, output, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { FocusTrapDirective } from '../../core/focus-trap';
import {
  BUILTIN_CLAIM_TYPES,
  BUILTIN_CLAIM_TYPE_SLUGS,
  type CustomClaimType,
  baseKindLabel,
  capitalize,
  isSynthesizedItem,
  truncateText,
} from '../../core/ui-utils';
import { relationLabel } from '../../core/viz-model';
import { CheckBadgeComponent } from '../../shared/check-badge.component';
import { ExportMenuComponent } from '../../shared/export-menu.component';
import { OwnerBadgeComponent } from '../../shared/owner-badge.component';
import { isUngroundedHumanItem } from './knowledge-helpers';

@Component({
  selector: 'lk-claim-inspector-drawer',
  standalone: true,
  imports: [FormsModule, FocusTrapDirective, OwnerBadgeComponent, CheckBadgeComponent, ExportMenuComponent],
  template: `
    <div class="drawer-scrim" (click)="requestClose.emit()"></div>
    <aside #claimDrawerEl lkFocusTrap class="inspector-drawer" role="dialog" aria-modal="true" aria-label="Claim Inspector" tabindex="-1">
      <header class="drawer-head row between">
        <div class="row">
          <span class="mono muted">{{ claim()['id'] }}</span>
          @if (isSynthesized(claim())) {
            <span class="chip synth-chip">Synthesized</span>
          }
          <span class="chip">{{ displayBaseKind(claim()) }}</span>
        </div>
        <div class="row">
          <lk-export-menu kind="item" [entityId]="String(claim()['id'])" [compact]="true" />
          <button type="button" class="ghost sm" (click)="requestClose.emit()" aria-label="Close inspector">✕</button>
        </div>
      </header>

      @if (confirmDiscard()) {
        <div class="discard-banner row between" role="alert">
          <span>You have unsaved changes in this inspector. Discard them?</span>
          <div class="row nowrap">
            <button type="button" class="ghost sm" (click)="cancelDiscard.emit()">Keep editing</button>
            <button type="button" class="danger sm" (click)="confirmDiscardProceed.emit()">Discard changes</button>
          </div>
        </div>
      }

      <div class="drawer-body stack">
        <section>
          <div class="row between mb-xs">
            <h3>Statement</h3>
            @if (!editingStatement()) {
              <button type="button" class="ghost sm" (click)="startEditStatement.emit(claim())">Edit</button>
            }
          </div>
          @if (editingStatement()) {
            <form class="stack" (ngSubmit)="saveStatement.emit(String(claim()['id']))">
              <textarea [ngModel]="editStatementText()" (ngModelChange)="editStatementTextChange.emit($event)" name="estmt" rows="4" required></textarea>
              <div class="row end">
                <button type="button" class="ghost sm" (click)="cancelEditStatement.emit()">Cancel</button>
                <button type="submit" class="primary sm" [disabled]="!editStatementText().trim() || mutating()">Save</button>
              </div>
            </form>
          } @else {
            <p class="prose" [class.retracted]="Boolean(claim()['retracted'])">{{ claim()['statement'] }}</p>
          }
        </section>

        <section class="row">
          <lk-owner-badge
            [owner]="String(claim()['owner'])"
            [originActor]="claim()['origin_actor'] ? String(claim()['origin_actor']) : null"
            [originModel]="claim()['origin_model'] ? String(claim()['origin_model']) : null"
            [approvedAt]="claim()['approved_at'] ? String(claim()['approved_at']) : null"
            [showAudit]="true"
          />
          @if (claim()['kind'] === 'finding' || claim()['kind'] === 'synthesized') {
            @let ct = normalizedClaimTypeFn()(claim());
            <select
              aria-label="Claim type"
              [disabled]="mutating()"
              [ngModel]="ct"
              (ngModelChange)="setClaimType.emit({ itemId: String(claim()['id']), claimType: $event })"
              name="inspectorClaimType"
            >
              <option value="">Finding</option>
              @for (bt of builtinClaimTypes; track bt.slug) {
                <option [value]="bt.slug">{{ bt.label }}</option>
              }
              @for (opt of customClaimTypes(); track opt.slug) {
                <option [value]="opt.slug">{{ opt.label }}</option>
              }
              @if (ct && !isBuiltinClaimType(ct) && !hasCustomClaimType(ct)) {
                <option [value]="ct">{{ claimTypeLabelFn()(ct) }} (removed)</option>
              }
            </select>
          }
          @if (claim()['kind'] === 'model') {
            <select aria-label="Explanation or process" #mtype (change)="setModelType.emit({ itemId: String(claim()['id']), modelType: $any(mtype.value) })">
              @if (!claim()['model_type']) { <option value="" selected disabled>Type not set</option> }
              <option value="explanation" [selected]="claim()['model_type'] === 'explanation'">Explanation: how and why</option>
              <option value="process" [selected]="claim()['model_type'] === 'process'">Process: what to do, in order</option>
            </select>
          }
          @if (claim()['kind'] !== 'synthesized') {
            <label class="check-inline synth-toggle" title="Attach or remove the Synthesized label on this item">
              <input
                type="checkbox"
                [checked]="isSynthesized(claim())"
                [disabled]="mutating()"
                (change)="setSynthesized.emit({ itemId: String(claim()['id']), synthesized: $any($event.target).checked, checkbox: $any($event.target) })"
              />
              <span>Synthesized</span>
            </label>
          }
          <lk-check-badge
            [state]="String(claim()['effective_check_state'] || claim()['check_state'])"
            [retracted]="Boolean(claim()['retracted'])"
            [ungrounded]="isUngroundedHuman(claim())"
          />
        </section>

        @if (isUngroundedHuman(claim())) {
          <p class="muted tiny-hint mb-0">No backing passage or supporting claim is linked yet. Link supporting claims below to ground this claim.</p>
        }

        @if (claim()['retracted'] && claim()['retracted_reason']) {
          <div class="alert warn mb-0">Retracted: {{ claim()['retracted_reason'] }}</div>
        }

        @for (c of claimCritiques(claim()); track c['id']) {
          <p class="critique">Critique ({{ c['owner'] === 'human' ? 'yours' : 'AI' }}): {{ c['note'] }}</p>
        }

        <section class="action-block stack">
          <div class="row">
            @if (claim()['owner'] !== 'human' || (claim()['effective_check_state'] || claim()['check_state']) !== 'checked') {
              <button type="button" class="primary sm" [disabled]="mutating()" (click)="approveClaim.emit(String(claim()['id']))">✓ Approve</button>
            }
            @if (claim()['check_state'] !== 'rejected' && !claim()['retracted']) {
              <button type="button" class="sm" [disabled]="mutating()" (click)="openAction.emit('reject')">✗ Reject</button>
            }
            @if (claim()['retracted']) {
              <button type="button" class="sm" [disabled]="mutating()" (click)="unretractClaim.emit(String(claim()['id']))">Un-retract</button>
            } @else if (claim()['kind'] !== 'question') {
              <button type="button" class="danger sm" [disabled]="mutating()" (click)="openAction.emit('retract')">Retract</button>
            }
            @if (claim()['kind'] === 'question') {
              <button type="button" class="sm" [disabled]="mutating()" (click)="findAnswers.emit(String(claim()['id']))">Find answers</button>
            }
            <button type="button" class="sm" (click)="verifyClaim.emit(String(claim()['id']))" [disabled]="!online()">Verify</button>
            <button type="button" class="sm" (click)="blindAuditClaim.emit(String(claim()['id']))" [disabled]="!online()">Blind audit</button>
            <button type="button" class="sm" (click)="startMap.emit(String(claim()['id']))">Map</button>
            <button type="button" class="ghost sm danger-link" [disabled]="mutating()" (click)="openAction.emit('delete')">Delete</button>
          </div>

          @if (inspectorAction() === 'reject') {
            <form class="inline-panel stack" (ngSubmit)="confirmReject.emit(String(claim()['id']))">
              <label class="field">
                <span class="label">Rejection reason (required)</span>
                <input type="text" [ngModel]="inspectorNote()" (ngModelChange)="inspectorNoteChange.emit($event)" name="rnote" placeholder="Why is this claim rejected?" required />
              </label>
              <div class="row between">
                <span class="muted tiny-hint">{{ inspectorNote().trim() ? '' : 'Enter a reason to enable Reject.' }}</span>
                <div class="row">
                  <button type="button" class="ghost sm" (click)="cancelAction.emit()">Cancel</button>
                  <button type="submit" class="danger sm" [disabled]="!inspectorNote().trim() || mutating()">Confirm Reject</button>
                </div>
              </div>
            </form>
          }

          @if (inspectorAction() === 'retract') {
            <form class="inline-panel stack" (ngSubmit)="confirmRetract.emit(String(claim()['id']))">
              <label class="field">
                <span class="label">Retraction reason (required)</span>
                <input type="text" [ngModel]="inspectorNote()" (ngModelChange)="inspectorNoteChange.emit($event)" name="retnote" placeholder="Reason for retracting this claim…" required />
              </label>
              <div class="row between">
                <span class="muted tiny-hint">{{ inspectorNote().trim() ? '' : 'Enter a reason to enable Retract.' }}</span>
                <div class="row">
                  <button type="button" class="ghost sm" (click)="cancelAction.emit()">Cancel</button>
                  <button type="submit" class="danger sm" [disabled]="!inspectorNote().trim() || mutating()">Confirm Retract</button>
                </div>
              </div>
            </form>
          }

          @if (inspectorAction() === 'delete') {
            @let deps = deleteDependents();
            <div class="inline-panel stack">
              <div class="danger-text">Permanently delete “{{ truncate(String(claim()['statement']), 100) }}”?</div>
              @if (deps.length > 0) {
                <div class="dep-warn">
                  <strong>{{ deps.length }} claim{{ deps.length === 1 ? '' : 's' }} rest{{ deps.length === 1 ? 's' : '' }} on this</strong>
                  (they will lose this link or become expired):
                  <ul class="dep-list">
                    @for (dep of deps.slice(0, 6); track dep.id) {
                      <li>{{ truncate(dep.statement, 90) }}</li>
                    }
                    @if (deps.length > 6) {
                      <li class="muted">…and {{ deps.length - 6 }} more</li>
                    }
                  </ul>
                </div>
              } @else {
                <span class="muted tiny-hint">No other claims rest on this. This cannot be undone.</span>
              }
              <div class="row end">
                <button type="button" class="ghost sm" (click)="cancelAction.emit()">Cancel</button>
                <button type="button" class="danger sm" [disabled]="mutating()" (click)="confirmDelete.emit(String(claim()['id']))">Confirm Delete</button>
              </div>
            </div>
          }
        </section>

        @if (openObjections(claim()).length > 0) {
          <section class="alert warn mb-0">
            <div class="mb-xs"><strong>Open Objections ({{ openObjections(claim()).length }})</strong></div>
            @for (ob of openObjections(claim()); track $index) {
              <div class="sub-meta">
                <strong>{{ ob['who'] || 'Objection' }}</strong>: {{ ob['why'] }}
                @if (ob['ref']) {
                  <span class="mono muted"> ({{ ob['ref'] }})</span>
                }
              </div>
            }
          </section>
        }

        <section>
          <div class="row between mb-xs">
            <h3>Verbatim Quotes ({{ claimQuotes(claim()).length }})</h3>
            @if (canAddQuote(claim())) {
              <button type="button" class="ghost sm" [disabled]="mutating()" (click)="toggleQuoteForm.emit()">
                {{ quoteFormOpen() ? 'Close' : '+ Add quote' }}
              </button>
            }
          </div>

          @if (quoteFormOpen() && canAddQuote(claim())) {
            <form class="inline-panel stack mb-sm" (ngSubmit)="addQuote.emit(String(claim()['id']))">
              @if (availableSourceQuotes().length > 0) {
                <select
                  aria-label="Select existing quote from source"
                  [ngModel]="newQuoteId()"
                  (ngModelChange)="newQuoteIdChange.emit($event)"
                  name="inspectorNewQuoteId"
                >
                  <option value="">{{ claim()['source_id'] ? 'Or paste a verbatim passage below…' : 'Select a verbatim quote…' }}</option>
                  @for (q of availableSourceQuotes(); track String(q['id'])) {
                    <option [value]="String(q['id'])">
                      {{ q['id'] }}@if (q['page']) { (p. {{ q['page'] }})} — {{ truncate(String(q['text'] || ''), 72) }}
                    </option>
                  }
                </select>
              }
              @if (!newQuoteId() && claim()['source_id']) {
                <textarea
                  [ngModel]="newQuoteText()"
                  (ngModelChange)="newQuoteTextChange.emit($event)"
                  name="inspectorNewQuoteText"
                  rows="2"
                  placeholder="Paste an exact verbatim passage from this source…"
                ></textarea>
              }
              <div class="row end">
                <button type="button" class="ghost sm" (click)="toggleQuoteForm.emit()">Cancel</button>
                <button
                  type="submit"
                  class="primary sm"
                  [disabled]="(!newQuoteId() && (!claim()['source_id'] || !newQuoteText().trim())) || mutating()"
                >
                  {{ mutating() ? 'Saving…' : 'Add quote' }}
                </button>
              </div>
            </form>
          }

          @if (claimQuotes(claim()).length === 0) {
            <p class="muted mb-0">No backing verbatim quotes attached.</p>
          } @else {
            <div class="stack">
              @for (q of claimQuotes(claim()); track q['id']) {
                <div class="quote-card lk-quote-box">
                  <div class="prose-sm">“{{ q['text'] }}”</div>
                  <div class="row between mt-xs">
                    <span class="muted mono sub-meta">
                      {{ sourceSlugFn()(String(q['source_id'] || claim()['source_id'] || '')) }}
                      @if (q['page']) { · p. {{ q['page'] }}}
                    </span>
                    <div class="row">
                      <button type="button" class="link-btn quote-link" (click)="openQuoteInPdf.emit({ quote: q, claim: claim() })">
                        View on PDF →
                      </button>
                      @if (canRemoveQuote(claim(), q)) {
                        <button
                          type="button"
                          class="ghost sm danger-link"
                          [disabled]="mutating()"
                          title="Remove this quotation from claim"
                          aria-label="Remove quotation"
                          (click)="removeQuote.emit({ itemId: String(claim()['id']), quoteId: String(q['id']) })"
                        >
                          Remove
                        </button>
                      }
                    </div>
                  </div>
                </div>
              }
            </div>
          }
        </section>

        <section>
          <div class="row between mb-xs">
            <h3>Links</h3>
            <button type="button" class="ghost sm" (click)="toggleLinkForm.emit()">
              {{ linkFormOpen() ? 'Close' : '+ Link item' }}
            </button>
          </div>

          @if (linkFormOpen()) {
            <form class="inline-panel stack mb-sm" (ngSubmit)="addLink.emit(String(claim()['id']))">
              <input
                type="search"
                [ngModel]="linkSearch()"
                (ngModelChange)="linkSearchChange.emit($event)"
                name="lsearch"
                aria-label="Filter target claims"
                placeholder="Search claims to link…"
              />
              <div class="row">
                <select [ngModel]="newLinkRel()" (ngModelChange)="linkRelChange.emit($event)" name="lrel" aria-label="Link relation">
                  <option value="supported_by">is supported by</option>
                  <option value="supports">supports</option>
                  <option value="contests">disagrees with</option>
                  <option value="answers">answers</option>
                </select>
                <select [ngModel]="newLinkTargetId()" (ngModelChange)="newLinkTargetIdChange.emit($event)" name="ltgt" aria-label="Target claim" class="grow link-target-select" required>
                  <option value="">{{ linkableItems().length === 0 ? 'No matching items' : 'Select target item (' + linkableItems().length + ')…' }}</option>
                  @for (other of linkableItems(); track other['id']) {
                    <option [value]="String(other['id'])" [title]="String(other['statement'])">{{ truncate(String(other['statement']), 72) }} ({{ displayKindFn()(other) }})</option>
                  }
                </select>
              </div>
              <div class="row end">
                <button type="submit" class="primary sm" [disabled]="!newLinkTargetId() || mutating()">Link</button>
              </div>
            </form>
          }

          @let outRels = claimRelations(claim());
          @let inRels = incomingRelations();
          @if (outRels.length === 0 && inRels.length === 0) {
            <p class="muted mb-0">No linked claims yet.</p>
          } @else {
            <div class="stack-xs">
              @for (r of outRels; track String(r['rel'] ?? '') + ':' + String(r['dst_item_id'] ?? '')) {
                <div class="link-row">
                  <span class="chip">{{ relationLabel(String(r['rel'])) }}</span>
                  <button type="button" class="link-btn grow" (click)="openClaim.emit(String(r['dst_item_id']))">
                    {{ itemStatementByIdFn()(String(r['dst_item_id'])) }}
                  </button>
                  <button type="button" class="ghost sm" title="Remove link" aria-label="Remove link" [disabled]="mutating()"
                    (click)="removeLink.emit({ srcId: String(claim()['id']), rel: String(r['rel']), dstId: String(r['dst_item_id']) })">✕</button>
                </div>
              }
              @for (r of inRels; track r.rel + r.srcId) {
                <div class="link-row">
                  <span class="chip">{{ relationLabel(r.rel, true) }}</span>
                  <button type="button" class="link-btn grow" (click)="openClaim.emit(r.srcId)">
                    {{ itemStatementByIdFn()(r.srcId) }}
                  </button>
                  <button type="button" class="ghost sm" title="Remove link" aria-label="Remove link" [disabled]="mutating()"
                    (click)="removeLink.emit({ srcId: r.srcId, rel: r.rel, dstId: String(claim()['id']) })">✕</button>
                </div>
              }
            </div>
          }
        </section>

        @if (claim()['kind'] === 'synthesized' || claim()['kind'] === 'model') {
          <section class="inline-panel stack">
            <h3>GRADE Confidence</h3>
            <p class="muted tiny-hint mb-0">Optional certainty rating (High → Very low) for how strongly the combined evidence supports this claim.</p>
            @if (claim()['check_state'] === 'rejected') {
              <p class="muted tiny-hint mb-0">Cannot rate GRADE while this claim is rejected. Approve it first to rate confidence.</p>
            } @else {
              @if (claim()['owner'] !== 'human' || (claim()['effective_check_state'] || claim()['check_state']) !== 'checked') {
                <p class="muted tiny-hint mb-0">Saving a GRADE rating also approves this claim as yours.</p>
              }
              <form class="stack" (ngSubmit)="saveGrade.emit(String(claim()['id']))">
                <div class="row">
                  <select [ngModel]="gradeLevelDraft()" (ngModelChange)="gradeLevelDraftChange.emit($event)" name="glevel" aria-label="GRADE confidence level">
                    <option value="">Not rated</option>
                    <option value="high">High</option>
                    <option value="moderate">Moderate</option>
                    <option value="low">Low</option>
                    <option value="very low">Very low</option>
                  </select>
                  <input
                    type="text"
                    [ngModel]="gradeBasisDraft()"
                    (ngModelChange)="gradeBasisDraftChange.emit($event)"
                    name="gbasis"
                    aria-label="GRADE basis"
                    placeholder="Basis (e.g. 4 empirical studies, consistent results)…"
                    class="grow"
                  />
                  <button type="submit" class="primary sm" [disabled]="mutating()">
                    {{ (claim()['owner'] !== 'human' || (claim()['effective_check_state'] || claim()['check_state']) !== 'checked') ? 'Save & approve' : 'Save' }}
                  </button>
                </div>
              </form>
            }
          </section>
        }

        @if (inspectorMeta(); as meta) {
          <section class="meta-footer">
            <div class="muted sub-meta mb-xs">
              Downstream impact: {{ meta.impact.length }} item(s) · Revisions: {{ meta.history.length }}
            </div>
            @for (h of meta.history.slice(0, 5); track h['rev_id']) {
              <div class="muted mono sub-meta">
                #{{ h['rev_id'] }} {{ h['actor'] }} {{ h['tool'] || '' }} — {{ h['summary'] }}
              </div>
            }
          </section>
        }
      </div>
    </aside>
  `,
  styles: [`
    .drawer-scrim { position: fixed; inset: 0; background: rgba(20, 20, 24, 0.22); z-index: 50; }
    .inspector-drawer {
      position: fixed;
      top: 0;
      right: 0;
      bottom: 0;
      width: min(520px, 94vw);
      background: var(--surface);
      border-left: 1px solid var(--border);
      box-shadow: var(--shadow-md);
      z-index: 60;
      display: flex;
      flex-direction: column;
    }
    .drawer-head { padding: 0.85rem 1.15rem; border-bottom: 1px solid var(--border); background: var(--surface-2); }
    .drawer-body { padding: 1.1rem 1.25rem 2rem; overflow-y: auto; flex: 1 1 auto; }
    .discard-banner {
      padding: 0.55rem 1.15rem;
      background: var(--warn-bg);
      color: var(--warn-fg);
      border-bottom: 1px solid var(--warn-fg);
      font-size: 0.85rem;
      gap: 0.5rem;
    }
    .action-block { padding: 0.7rem 0; border-top: 1px solid var(--border); border-bottom: 1px solid var(--border); }
    .inline-panel { padding: 0.7rem 0.8rem; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--bg); }
    .quote-card {
      padding: 0.6rem 0.8rem;
      border-left: 2px solid var(--border-strong);
      background: var(--surface-2);
      border-radius: 0 var(--radius-sm) var(--radius-sm) 0;
    }
    .quote-link { font-size: 0.8rem; color: var(--accent); }
    .prose-sm { font-family: var(--font-read); font-size: 0.94rem; line-height: 1.55; }
    .link-target-select { min-width: 0; max-width: 100%; }
    .synth-chip { background: var(--accent-soft); color: var(--accent); border-color: transparent; font-weight: 550; }
    .synth-toggle { font-size: 0.82rem; gap: 0.3rem; cursor: pointer; }
    .link-row { display: flex; align-items: baseline; gap: 0.5rem; padding: 0.3rem 0; border-top: 1px solid var(--border); }
    .link-row:first-child { border-top: 0; padding-top: 0; }
    .dep-warn { font-size: 0.84rem; color: var(--warn-fg); }
    .dep-list { margin: 0.3rem 0 0; padding-left: 1.15rem; font-size: 0.82rem; color: var(--text); }
    .danger-link { color: var(--danger-fg); }
    .tiny-hint { font-size: 0.78rem; }
    .meta-footer { padding-top: 0.65rem; border-top: 1px solid var(--border); }
  `],
})
export class ClaimInspectorDrawerComponent {
  readonly String = String;
  readonly Boolean = Boolean;
  readonly truncate = truncateText;
  readonly relationLabel = relationLabel;
  readonly isUngroundedHuman = isUngroundedHumanItem;

  readonly claimDrawerEl = viewChild<ElementRef<HTMLElement>>('claimDrawerEl');

  readonly claim = input.required<Record<string, unknown>>();
  readonly confirmDiscard = input<boolean>(false);
  readonly editingStatement = input<boolean>(false);
  readonly editStatementText = input<string>('');
  readonly mutating = input<boolean>(false);
  readonly online = input<boolean>(true);
  readonly customClaimTypes = input<readonly CustomClaimType[]>([]);
  readonly inspectorAction = input<'' | 'reject' | 'retract' | 'delete'>('');
  readonly inspectorNote = input<string>('');
  readonly deleteDependents = input<Array<{ id: string; statement: string }>>([]);
  readonly linkFormOpen = input<boolean>(false);
  readonly quoteFormOpen = input<boolean>(false);
  readonly newQuoteId = input<string>('');
  readonly newQuoteText = input<string>('');
  readonly availableSourceQuotes = input<Record<string, unknown>[]>([]);
  readonly linkSearch = input<string>('');
  readonly newLinkRel = input<'supported_by' | 'supports' | 'contests' | 'answers'>('supported_by');
  readonly newLinkTargetId = input<string>('');
  readonly linkableItems = input<Record<string, unknown>[]>([]);
  readonly incomingRelations = input<Array<{ srcId: string; rel: string }>>([]);
  readonly gradeLevelDraft = input<string>('');
  readonly gradeBasisDraft = input<string>('');
  readonly inspectorMeta = input<{ impact: Record<string, unknown>[]; history: Record<string, unknown>[] } | null>(null);

  readonly displayKindFn = input<(it: Record<string, unknown>) => string>(() => '');
  readonly normalizedClaimTypeFn = input<(claim: Record<string, unknown>) => string>(() => '');
  readonly claimTypeLabelFn = input<(slug: string) => string>((s) => s);
  readonly sourceSlugFn = input<(id: string) => string>((id) => id);
  readonly itemStatementByIdFn = input<(id: string) => string>((id) => id);

  readonly requestClose = output<void>();
  readonly cancelDiscard = output<void>();
  readonly confirmDiscardProceed = output<void>();
  readonly startEditStatement = output<Record<string, unknown>>();
  readonly cancelEditStatement = output<void>();
  readonly editStatementTextChange = output<string>();
  readonly saveStatement = output<string>();
  readonly setClaimType = output<{ itemId: string; claimType: string }>();
  readonly setSynthesized = output<{ itemId: string; synthesized: boolean; checkbox?: HTMLInputElement }>();
  readonly setModelType = output<{ itemId: string; modelType: 'explanation' | 'process' }>();
  readonly approveClaim = output<string>();
  readonly openAction = output<'reject' | 'retract' | 'delete'>();
  readonly cancelAction = output<void>();
  readonly inspectorNoteChange = output<string>();
  readonly confirmReject = output<string>();
  readonly confirmRetract = output<string>();
  readonly unretractClaim = output<string>();
  readonly confirmDelete = output<string>();
  readonly findAnswers = output<string>();
  readonly verifyClaim = output<string>();
  readonly blindAuditClaim = output<string>();
  readonly startMap = output<string>();
  readonly openQuoteInPdf = output<{ quote: Record<string, unknown>; claim: Record<string, unknown> }>();
  readonly toggleQuoteForm = output<void>();
  readonly newQuoteIdChange = output<string>();
  readonly newQuoteTextChange = output<string>();
  readonly addQuote = output<string>();
  readonly removeQuote = output<{ itemId: string; quoteId: string }>();
  readonly toggleLinkForm = output<void>();
  readonly linkSearchChange = output<string>();
  readonly linkRelChange = output<'supported_by' | 'supports' | 'contests' | 'answers'>();
  readonly newLinkTargetIdChange = output<string>();
  readonly addLink = output<string>();
  readonly openClaim = output<string>();
  readonly removeLink = output<{ srcId: string; rel: string; dstId: string }>();
  readonly gradeLevelDraftChange = output<string>();
  readonly gradeBasisDraftChange = output<string>();
  readonly saveGrade = output<string>();

  readonly builtinClaimTypes = BUILTIN_CLAIM_TYPES;

  isSynthesized(claim: Record<string, unknown>): boolean {
    return isSynthesizedItem(claim);
  }

  displayBaseKind(claim: Record<string, unknown>): string {
    return capitalize(baseKindLabel(claim, this.customClaimTypes()));
  }

  isBuiltinClaimType(slug: string): boolean {
    return BUILTIN_CLAIM_TYPE_SLUGS.has(slug);
  }

  hasCustomClaimType(slug: string): boolean {
    return this.customClaimTypes().some((t) => t.slug === slug);
  }

  claimCritiques(claim: Record<string, unknown>): Record<string, unknown>[] {
    return (claim['critiques'] as Record<string, unknown>[] | undefined) ?? [];
  }

  openObjections(it: Record<string, unknown>): Record<string, unknown>[] {
    const objs = (it['objections'] as Record<string, unknown>[] | undefined) ?? [];
    return objs.filter((o) => !o['settled']);
  }

  claimQuotes(it: Record<string, unknown>): Record<string, unknown>[] {
    return (it['quotes'] as Record<string, unknown>[] | undefined) ?? [];
  }

  canAddQuote(it: Record<string, unknown>): boolean {
    const kind = String(it['kind'] ?? '');
    return kind === 'finding' || kind === 'cited' || kind === 'synthesized' || kind === 'model' || kind === 'question';
  }

  canRemoveQuote(it: Record<string, unknown>, quote: Record<string, unknown>): boolean {
    const quotes = this.claimQuotes(it);
    const kind = String(it['kind'] ?? '');
    if ((kind === 'finding' || kind === 'cited') && quotes.length <= 1) return false;
    const itemSid = String(it['source_id'] ?? '').trim();
    const qid = String(quote['id'] ?? '');
    if ((kind === 'finding' || kind === 'cited') && itemSid) {
      const remaining = quotes.filter((q) => String(q['id'] ?? '') !== qid);
      return remaining.some((q) => String(q['source_id'] ?? '') === itemSid);
    }
    return quotes.length > 1;
  }

  claimRelations(it: Record<string, unknown>): Record<string, unknown>[] {
    return (it['relations'] as Record<string, unknown>[] | undefined) ?? [];
  }
}

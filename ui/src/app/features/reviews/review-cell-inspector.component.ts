import { NgTemplateOutlet } from '@angular/common';
import { Component, DestroyRef, effect, inject, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { asRecord, extractError } from '../../core/ui-utils';
import { CheckBadgeComponent } from '../../shared/check-badge.component';
import { OwnerBadgeComponent } from '../../shared/owner-badge.component';
import { REVIEWS_SHARED_STYLES } from './reviews-shared.styles';
import { ReviewsStore } from './reviews.store';

type StanceValue = 'supports' | 'contests' | 'mixed' | '';

@Component({
  selector: 'lk-review-cell-inspector',
  standalone: true,
  imports: [NgTemplateOutlet, FormsModule, OwnerBadgeComponent, CheckBadgeComponent],
  template: `
    @if (store.selectedCell(); as sc) {
      <aside class="card inspector-drawer" aria-label="Cell Inspector">
        <div class="row between mb-sm inspector-head">
          <div class="grow">
            <h3 class="inspector-title">Cell Inspector</h3>
            <div class="row">
              <button type="button" class="link-btn" (click)="store.cite.openSource(sc.sourceSlug)">
                {{ sc.sourceTitle }}
              </button>
              <span class="muted">·</span>
              <span class="chip">{{ sc.colLabel }}</span>
            </div>
          </div>
          <button
            type="button"
            class="ghost sm icon-close-btn"
            aria-label="Close cell inspector"
            title="Close (Esc)"
            (click)="store.closeCellInspector()"
          >✕</button>
        </div>

        @if (sc.colKind === 'profile') {
          @let pcell = store.currentProfileCell();
          @let pKey = 'profile:' + sc.sourceId + ':' + sc.colKey;
          @if (editingProfileCell()) {
            <form class="stack edit-box" (ngSubmit)="saveProfileCellEdit()">
              <label class="field">
                <span class="label">{{ sc.colLabel }}</span>
                <textarea
                  [(ngModel)]="profileEditValue"
                  name="profEditVal"
                  rows="3"
                  placeholder="Enter value for {{ sc.colLabel }}…"
                  required
                ></textarea>
              </label>
              <div class="row">
                <button type="submit" class="primary sm" [disabled]="!profileEditValue.trim() || store.mutating()">
                  {{ store.mutating() ? 'Saving…' : 'Save value' }}
                </button>
                <button type="button" class="ghost sm" [disabled]="store.mutating()" (click)="editingProfileCell.set(false)">
                  Cancel
                </button>
              </div>
            </form>
          } @else if (pcell) {
            @let pquote = profileCellQuote(pcell);
            <div class="stack">
              <div class="prose">{{ pcell['value'] }}</div>
              <div class="row">
                <lk-owner-badge [owner]="String(pcell['owner'] || 'agent')" />
                <lk-check-badge [state]="String(pcell['check_state'] || 'unchecked')" />
                @if (!pquote && pcell['quote_id']) {
                  <button
                    type="button"
                    class="link-btn quote-link"
                    (click)="store.openQuoteRef(sc.sourceSlug, String(pcell['quote_id']))"
                  >
                    View verbatim quote in source →
                  </button>
                }
              </div>
              @if (pquote) {
                <ng-container
                  [ngTemplateOutlet]="quoteSnippet"
                  [ngTemplateOutletContext]="{ text: pquote['text'], page: pquote['page'], pageRef: pquote['page_ref'], quoteObj: pquote, slug: sc.sourceSlug }"
                />
              }
              @if (pcell['check_note']) {
                <div class="muted sub-meta">
                  {{ pcell['check_state'] === 'rejected' ? 'Rejection note:' : 'Note:' }} {{ pcell['check_note'] }}
                </div>
              }
              <div class="row">
                @if (pcell['owner'] !== 'human' || pcell['check_state'] !== 'checked') {
                  <button type="button" class="primary sm" [disabled]="store.mutating()" (click)="approveProfileCell()">
                    ✓ Approve
                  </button>
                }
                <button type="button" class="sm" [disabled]="store.mutating()" (click)="startEditProfileCell(pcell)">
                  Edit
                </button>
                @if (pcell['check_state'] !== 'rejected') {
                  <button type="button" class="danger sm" [disabled]="store.mutating()" (click)="openRejectTarget(pKey)">
                    ✗ Reject
                  </button>
                }
                <ng-container
                  [ngTemplateOutlet]="confirmDelete"
                  [ngTemplateOutletContext]="{ key: pKey, prompt: 'Delete profile field from this paper (affects all reviews)?', kind: 'profile', id: '' }"
                />
              </div>
              @if (rejectTarget() === pKey) {
                <ng-container
                  [ngTemplateOutlet]="rejectForm"
                  [ngTemplateOutletContext]="{ name: 'pnote', kind: 'profile', id: '', extraClass: '' }"
                />
              }
            </div>
          } @else {
            <div class="stack">
              <p class="muted mb-0">No value extracted for <strong>{{ sc.colLabel }}</strong> yet.</p>
              <div class="row">
                <button type="button" class="primary sm" (click)="startEditProfileCell(null)">+ Add value</button>
              </div>
            </div>
          }
        } @else {
          @let fcells = store.currentFindingCells();
          @if (fcells.length === 0) {
            <p class="muted mb-sm">No findings extracted for <strong>{{ sc.colLabel }}</strong> yet.</p>
          } @else {
            <div class="stack mb-sm">
              @for (f of fcells; track f['id']) {
                @let fid = String(f['id']);
                <div class="finding-box">
                  @if (editingFindingId() === fid) {
                    <form class="stack" (ngSubmit)="saveFindingEdit(fid)">
                      <label class="field">
                        <span class="label">Statement</span>
                        <textarea [(ngModel)]="editFindingStatement" name="efStmt" rows="3" required></textarea>
                      </label>
                      <ng-container
                        [ngTemplateOutlet]="stanceSelect"
                        [ngTemplateOutletContext]="{ label: 'Stance', name: 'efStance', target: 'edit' }"
                      />
                      <div class="row">
                        <button type="submit" class="primary sm" [disabled]="!editFindingStatement.trim() || store.mutating()">
                          {{ store.mutating() ? 'Saving…' : 'Save changes' }}
                        </button>
                        <button type="button" class="ghost sm" [disabled]="store.mutating()" (click)="editingFindingId.set('')">
                          Cancel
                        </button>
                      </div>
                    </form>
                  } @else {
                    <div class="prose mb-xs">{{ f['statement'] }}</div>
                    <div class="row mb-xs">
                      <span class="mono muted">{{ fid }}</span>
                      @if (f['stance']) { <span class="chip">{{ f['stance'] }}</span> }
                      <lk-owner-badge
                        [owner]="String(f['owner'] || 'agent')"
                        [originActor]="f['origin_actor'] ? String(f['origin_actor']) : null"
                        [originModel]="f['origin_model'] ? String(f['origin_model']) : null"
                        [approvedAt]="f['approved_at'] ? String(f['approved_at']) : null"
                      />
                      <lk-check-badge
                        [state]="String(f['effective_check_state'] || f['check_state'] || 'unchecked')"
                        [retracted]="Boolean(f['retracted'])"
                      />
                    </div>

                    @for (q of itemQuotes(f); track q['id']) {
                      <div class="quote-snippet-wrap">
                        <ng-container
                          [ngTemplateOutlet]="quoteSnippet"
                          [ngTemplateOutletContext]="{ text: q['text'], page: q['page'], pageRef: q['page_ref'], quoteObj: q, slug: String(q['source_slug'] || (q['source_id'] && q['source_id'] !== sc.sourceId ? q['source_id'] : sc.sourceSlug)) }"
                        />
                        @if (canRemoveFindingQuote(f, q)) {
                          <button
                            type="button"
                            class="ghost sm quote-rm-btn"
                            [disabled]="store.mutating()"
                            title="Remove quotation from finding"
                            aria-label="Remove quotation"
                            (click)="removeQuoteFromFinding(f, String(q['id']))"
                          >
                            ✕
                          </button>
                        }
                      </div>
                    }

                    @if (addingQuoteForFindingId() === fid) {
                      <form class="stack edit-box mt-xs" (ngSubmit)="submitAddQuoteToFinding(f)">
                        @if (availableQuotesForFinding(f).length > 0) {
                          <select [(ngModel)]="findingQuoteId" [name]="'fqId_' + fid" aria-label="Select existing quote">
                            <option value="">— Or paste a new verbatim passage below —</option>
                            @for (q of availableQuotesForFinding(f); track q['id']) {
                              <option [value]="String(q['id'])">
                                {{ q['page'] ? 'p.' + q['page'] + ' · ' : '' }}{{ String(q['text'] || '').slice(0, 90) }}
                              </option>
                            }
                          </select>
                        }
                        @if (!findingQuoteId) {
                          <textarea
                            [(ngModel)]="findingQuoteText"
                            [name]="'fqTxt_' + fid"
                            rows="2"
                            placeholder="Paste exact verbatim text from the source…"
                          ></textarea>
                        }
                        <div class="row">
                          <button
                            type="submit"
                            class="primary sm"
                            [disabled]="(!findingQuoteId && !findingQuoteText.trim()) || store.mutating()"
                          >
                            {{ store.mutating() ? 'Saving…' : 'Add quotation' }}
                          </button>
                          <button type="button" class="ghost sm" (click)="addingQuoteForFindingId.set('')">Cancel</button>
                        </div>
                      </form>
                    }

                    @if (store.activeReviewAppraisal()) {
                      @for (c of itemCritiques(f); track c['id']) {
                        <p class="prose-sm critique">Critique ({{ c['owner'] === 'human' ? 'yours' : 'AI' }}): {{ c['note'] }}</p>
                      }
                    }

                    <div class="row mt-xs">
                      @if (f['owner'] !== 'human' || (f['effective_check_state'] || f['check_state']) !== 'checked') {
                        <button type="button" class="primary sm" [disabled]="store.mutating()" (click)="approveFinding(fid)">
                          ✓ Approve
                        </button>
                      }
                      <button type="button" class="sm" [disabled]="store.mutating()" (click)="startEditFinding(f)">Edit</button>
                      <button type="button" class="sm" [disabled]="store.mutating()" (click)="openAddQuoteToFinding(fid)">+ Quote</button>
                      @if (f['check_state'] !== 'rejected' && !f['retracted']) {
                        <button type="button" class="danger sm" [disabled]="store.mutating()" (click)="openRejectTarget('item:' + fid)">
                          ✗ Reject
                        </button>
                      }
                      <ng-container
                        [ngTemplateOutlet]="confirmDelete"
                        [ngTemplateOutletContext]="{ key: 'item:' + fid, prompt: 'Delete finding everywhere?', kind: 'finding', id: fid }"
                      />
                    </div>

                    @if (rejectTarget() === 'item:' + fid) {
                      <ng-container
                        [ngTemplateOutlet]="rejectForm"
                        [ngTemplateOutletContext]="{ name: 'fnote_' + fid, kind: 'finding', id: fid, extraClass: 'mt-xs' }"
                      />
                    }
                  }
                </div>
              }
            </div>
          }

          <!-- Add Finding Manually in Cell (U6-8) -->
          @if (addingFindingOpen()) {
            <form class="stack edit-box" (ngSubmit)="submitAddFinding()">
              <strong class="small-h">Add finding for {{ sc.colLabel }}</strong>
              <label class="field">
                <span class="label">Finding statement</span>
                <textarea [(ngModel)]="addFindingStatement" name="afStmt" rows="2" placeholder="State the finding from this paper…" required></textarea>
              </label>
              <ng-container
                [ngTemplateOutlet]="stanceSelect"
                [ngTemplateOutletContext]="{ label: 'Stance (optional)', name: 'afStance', target: 'add' }"
              />
              @for (qDraft of addFindingQuotes; track $index; let idx = $index) {
                <div class="stack quote-draft-box">
                  <div class="row between">
                    <span class="label">Quotation #{{ idx + 1 }}</span>
                    @if (addFindingQuotes.length > 1) {
                      <button type="button" class="ghost sm quote-rm-btn" (click)="removeAddFindingQuoteRow(idx)" aria-label="Remove quotation">✕</button>
                    }
                  </div>
                  @if (cellSourceQuotes().length > 0) {
                    <select [(ngModel)]="qDraft.quoteId" [name]="'afQuoteId_' + idx" aria-label="Existing quote from this source">
                      <option value="">— Or paste a new verbatim passage below —</option>
                      @for (q of cellSourceQuotes(); track q['id']) {
                        <option [value]="String(q['id'])">
                          {{ q['page'] ? 'p.' + q['page'] + ' · ' : '' }}{{ String(q['text'] || '').slice(0, 90) }}
                        </option>
                      }
                    </select>
                  }
                  @if (!qDraft.quoteId) {
                    <textarea [(ngModel)]="qDraft.text" [name]="'afQuoteText_' + idx" rows="2" placeholder="Paste exact verbatim text from the source…"></textarea>
                  }
                </div>
              }
              <div class="row">
                <button type="button" class="ghost sm" (click)="addFindingQuoteRow()">+ Add quotation</button>
              </div>
              <div class="row">
                <button
                  type="submit"
                  class="primary sm"
                  [disabled]="!addFindingStatement.trim() || !hasValidAddFindingQuote() || store.mutating()"
                >
                  {{ store.mutating() ? 'Saving…' : 'Save finding' }}
                </button>
                <button type="button" class="ghost sm" [disabled]="store.mutating()" (click)="addingFindingOpen.set(false)">
                  Cancel
                </button>
              </div>
            </form>
          } @else {
            <div class="row">
              <button type="button" class="sm" (click)="openAddFindingForm()">+ Add finding</button>
            </div>
          }
        }

        <!-- Second Reader (Blind) Side-by-Side Comparison (U6-9) -->
        @if (store.currentBlindCell(); as blind) {
          <div class="blind-box mt-sm">
            <div class="row between mb-xs">
              <strong class="small-h">Second Reader (Blind)</strong>
              @if (blind.stance) { <span class="chip">{{ blind.stance }}</span> }
            </div>
            @if (blind.value) {
              <div class="prose-sm mb-xs">{{ blind.value }}</div>
            } @else if (blind.stance) {
              <div class="muted sub-meta">Recorded stance: <strong>{{ blind.stance }}</strong></div>
            }
            @if (blind.quote) {
              <ng-container
                [ngTemplateOutlet]="quoteSnippet"
                [ngTemplateOutletContext]="{ text: blind.quote, page: null, pageRef: null, quoteObj: null, slug: sc.sourceSlug }"
              />
            }
          </div>
        }
      </aside>
    }

    <ng-template #quoteSnippet let-text="text" let-page="page" let-pageRef="pageRef" let-quoteObj="quoteObj" let-slug="slug">
      <div class="quote-snippet">
        <span class="prose-sm">“{{ text }}”</span>
        <button
          type="button"
          class="link-btn quote-link"
          (click)="quoteObj ? store.openQuoteObj(slug, quoteObj) : store.cite.openSource(slug, { quote: String(text || '') })"
        >
          @if (page) {View verbatim quote on PDF {{ pageRef || 'p. ' + page }} →} @else {View verbatim quote in source →}
        </button>
      </div>
    </ng-template>

    <ng-template #confirmDelete let-key="key" let-prompt="prompt" let-kind="kind" let-id="id">
      @if (confirmDeleteCellKey() === key) {
        <span class="danger-text sub-meta">{{ prompt }}</span>
        <button type="button" class="danger sm" [disabled]="store.mutating()" (click)="executeDelete(kind, id)">
          Confirm delete
        </button>
        <button type="button" class="ghost sm" [disabled]="store.mutating()" (click)="confirmDeleteCellKey.set('')">
          Cancel
        </button>
      } @else {
        <button type="button" class="ghost sm danger-text" [disabled]="store.mutating()" (click)="requestDeleteCell(key)">
          Delete
        </button>
      }
    </ng-template>

    <ng-template #rejectForm let-name="name" let-kind="kind" let-id="id" let-extraClass="extraClass">
      <form class="stack inline-reject" [class.mt-xs]="extraClass === 'mt-xs'" (ngSubmit)="executeReject(kind, id)">
        <input type="text" [(ngModel)]="rejectNote" [name]="name" [attr.name]="name" placeholder="Rejection reason (required)…" required />
        <div class="row">
          <button type="submit" class="danger sm" [disabled]="!rejectNote.trim() || store.mutating()">Confirm Reject</button>
          <button type="button" class="ghost sm" (click)="cancelReject()">Cancel</button>
        </div>
      </form>
    </ng-template>

    <ng-template #stanceSelect let-label="label" let-name="name" let-target="target">
      <label class="field">
        <span class="label">{{ label }}</span>
        <select
          [ngModel]="target === 'edit' ? editFindingStance : addFindingStance"
          (ngModelChange)="target === 'edit' ? (editFindingStance = $event) : (addFindingStance = $event)"
          [name]="name"
          [attr.name]="name"
        >
          <option value="">Unspecified</option>
          <option value="supports">supports</option>
          <option value="contests">contests</option>
          <option value="mixed">mixed</option>
        </select>
      </label>
    </ng-template>
  `,
  styles: [
    REVIEWS_SHARED_STYLES,
    `
      :host { display: block; }
      .inspector-drawer {
        position: fixed;
        top: 4.5rem;
        right: 1.25rem;
        z-index: 40;
        width: min(430px, calc(100vw - 2rem));
        max-height: calc(100vh - 5.5rem);
        overflow-y: auto;
        border-color: var(--accent);
        box-shadow: var(--shadow-lg, 0 12px 32px rgba(0, 0, 0, 0.22));
        margin-bottom: 0;
      }
      @media (max-width: 640px) {
        .inspector-drawer {
          left: 0.75rem;
          right: 0.75rem;
          width: auto;
          top: 4rem;
          max-height: calc(100vh - 4.75rem);
        }
      }
      .inspector-head { align-items: flex-start; }
      .inspector-title { margin: 0 0 0.2rem; font-size: 1rem; }
      .edit-box { padding: 0.65rem 0.75rem; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface-2); }
      .blind-box { padding: 0.65rem 0.8rem; border: 1px solid var(--warn-fg); border-radius: var(--radius-sm); background: var(--warn-bg); }
      .finding-box { padding: 0.75rem 0.9rem; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--bg); }
      .quote-snippet { margin-top: 0.4rem; padding: 0.4rem 0.65rem; border-left: 2px solid var(--border-strong); background: var(--surface); font-size: 0.86rem; display: flex; flex-direction: column; gap: 0.2rem; }
      .quote-snippet-wrap { display: flex; align-items: flex-start; gap: 0.25rem; }
      .quote-snippet-wrap > .quote-snippet { flex: 1 1 auto; min-width: 0; }
      .quote-rm-btn { margin-top: 0.4rem; flex: 0 0 auto; min-height: 22px; padding: 0 0.35rem; font-size: 0.72rem; color: var(--muted); }
      .quote-rm-btn:hover { color: var(--danger-fg); background: var(--danger-bg); }
      .quote-draft-box { padding: 0.45rem 0.55rem; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface); }
      .quote-link { font-size: 0.8rem; color: var(--accent); align-self: flex-start; }
      .inline-reject { padding: 0.5rem; background: var(--surface-2); border-radius: var(--radius-sm); }
      .critique { margin: 0; padding-left: 0.65rem; border-left: 2px solid var(--warn-fg); }
    `,
  ],
})
export class ReviewCellInspectorComponent {
  readonly store = inject(ReviewsStore);
  private readonly destroyRef = inject(DestroyRef);
  readonly String = String;
  readonly Boolean = Boolean;

  readonly editingProfileCell = signal(false);
  profileEditValue = '';
  readonly editingFindingId = signal('');
  editFindingStatement = '';
  editFindingStance: StanceValue = '';
  readonly addingFindingOpen = signal(false);
  addFindingStatement = '';
  addFindingStance: StanceValue = '';
  addFindingQuoteId = '';
  addFindingQuoteText = '';
  addFindingQuotes: Array<{ quoteId: string; text: string }> = [{ quoteId: '', text: '' }];
  readonly addingQuoteForFindingId = signal('');
  findingQuoteId = '';
  findingQuoteText = '';
  readonly cellSourceQuotes = signal<Record<string, unknown>[]>([]);
  readonly rejectTarget = signal('');
  rejectNote = '';
  readonly confirmDeleteCellKey = signal('');

  private addFindingQuotesSeq = 0;

  constructor() {
    const unregister = this.store.registerInspectorHooks({
      cancel: () => this.cancelActiveSubform(),
      reset: () => this.resetSubforms(),
    });
    this.destroyRef.onDestroy(unregister);

    let prevSeq = untracked(() => this.store.inspectorResetSeq());
    effect(() => {
      const seq = this.store.inspectorResetSeq();
      if (seq !== prevSeq) {
        prevSeq = seq;
        untracked(() => this.resetSubforms());
      }
    });
  }

  resetSubforms(): void {
    ++this.addFindingQuotesSeq;
    this.rejectTarget.set('');
    this.rejectNote = '';
    this.confirmDeleteCellKey.set('');
    this.editingProfileCell.set(false);
    this.editingFindingId.set('');
    this.addingFindingOpen.set(false);
    this.addingQuoteForFindingId.set('');
    this.findingQuoteId = '';
    this.findingQuoteText = '';
    this.cellSourceQuotes.set([]);
  }

  cancelActiveSubform(): boolean {
    if (this.editingProfileCell()) {
      this.editingProfileCell.set(false);
      return true;
    }
    if (this.editingFindingId()) {
      this.editingFindingId.set('');
      return true;
    }
    if (this.addingFindingOpen()) {
      this.addingFindingOpen.set(false);
      return true;
    }
    if (this.addingQuoteForFindingId()) {
      this.addingQuoteForFindingId.set('');
      return true;
    }
    if (this.rejectTarget()) {
      this.cancelReject();
      return true;
    }
    if (this.confirmDeleteCellKey()) {
      this.confirmDeleteCellKey.set('');
      return true;
    }
    return false;
  }

  startEditProfileCell(pcell: Record<string, unknown> | null): void {
    this.profileEditValue = pcell?.['value'] ? String(pcell['value']) : '';
    this.editingProfileCell.set(true);
    this.rejectTarget.set('');
  }

  async saveProfileCellEdit(): Promise<void> {
    const sc = this.store.selectedCell();
    if (!sc) return;
    const pcell = this.store.currentProfileCell();
    const quoteId = pcell?.['quote_id'] ? String(pcell['quote_id']) : null;
    await this.store.saveProfileCellEdit(sc, this.profileEditValue, quoteId, () => this.editingProfileCell.set(false));
  }

  startEditFinding(f: Record<string, unknown>): void {
    this.editingFindingId.set(String(f['id']));
    this.editFindingStatement = String(f['statement'] ?? '');
    this.editFindingStance = (f['stance'] ? String(f['stance']) : '') as StanceValue;
    this.rejectTarget.set('');
  }

  async saveFindingEdit(itemId: string): Promise<void> {
    await this.store.saveFindingEdit(itemId, this.editFindingStatement, this.editFindingStance, () =>
      this.editingFindingId.set(''),
    );
  }

  private async loadCellSourceQuotes(targetSourceId: string): Promise<Record<string, unknown>[]> {
    const seq = ++this.addFindingQuotesSeq;
    try {
      const res = await this.store.api.client.GET('/api/quotes', { params: { query: { source_id: targetSourceId } } });
      if (seq !== this.addFindingQuotesSeq) return [];
      const cur = this.store.selectedCell();
      if (cur && cur.sourceId !== targetSourceId) return [];
      if (res.error) {
        this.cellSourceQuotes.set([]);
        this.store.toast.show(extractError(res.error, 'Failed to load source quotes'), 'error');
        return [];
      }
      const quotes = ((res.data as Record<string, unknown>[] | undefined) ?? []).filter(
        (q) => String(q['check_state'] ?? '') !== 'rejected' && String(q['label'] ?? '').toLowerCase() !== 'critique',
      );
      this.cellSourceQuotes.set(quotes);
      return quotes;
    } catch (e) {
      if (seq === this.addFindingQuotesSeq) {
        this.cellSourceQuotes.set([]);
        this.store.toast.show(extractError(e, 'Failed to load source quotes'), 'error');
      }
      return [];
    }
  }

  addFindingQuoteRow(): void {
    this.addFindingQuotes.push({ quoteId: '', text: '' });
  }

  removeAddFindingQuoteRow(idx: number): void {
    if (this.addFindingQuotes.length <= 1) return;
    this.addFindingQuotes.splice(idx, 1);
  }

  hasValidAddFindingQuote(): boolean {
    return this.addFindingQuotes.some((q) => Boolean(q.quoteId.trim() || q.text.trim()));
  }

  canRemoveFindingQuote(f: Record<string, unknown>, quote: Record<string, unknown>): boolean {
    const quotes = this.itemQuotes(f);
    if (quotes.length <= 1) return false;
    const itemSid = String(f['source_id'] ?? '').trim();
    const qid = String(quote['id'] ?? '');
    if (itemSid) {
      return quotes.some((q) => String(q['id'] ?? '') !== qid && String(q['source_id'] ?? '') === itemSid);
    }
    return true;
  }

  availableQuotesForFinding(f: Record<string, unknown>): Record<string, unknown>[] {
    const existing = new Set(this.itemQuotes(f).map((q) => String(q['id'] ?? '')));
    return this.cellSourceQuotes().filter((q) => !existing.has(String(q['id'] ?? '')));
  }

  async openAddQuoteToFinding(findingId: string): Promise<void> {
    if (this.addingQuoteForFindingId() === findingId) {
      this.addingQuoteForFindingId.set('');
      return;
    }
    const sc = this.store.selectedCell();
    if (!sc) return;
    this.findingQuoteId = '';
    this.findingQuoteText = '';
    this.addingQuoteForFindingId.set(findingId);
    await this.loadCellSourceQuotes(sc.sourceId);
  }

  async submitAddQuoteToFinding(f: Record<string, unknown>): Promise<void> {
    const sc = this.store.selectedCell();
    if (!sc) return;
    const existingIds = this.itemQuotes(f).map((q) => String(q['id'] ?? '')).filter(Boolean);
    await this.store.addQuoteToFinding(
      sc,
      String(f['id']),
      existingIds,
      { quoteId: this.findingQuoteId, quoteText: this.findingQuoteText },
      () => {
        this.addingQuoteForFindingId.set('');
        this.findingQuoteId = '';
        this.findingQuoteText = '';
      },
    );
  }

  async removeQuoteFromFinding(f: Record<string, unknown>, quoteId: string): Promise<void> {
    const existingIds = this.itemQuotes(f).map((q) => String(q['id'] ?? '')).filter(Boolean);
    await this.store.removeQuoteFromFinding(String(f['id']), existingIds, quoteId);
  }

  async openAddFindingForm(): Promise<void> {
    const sc = this.store.selectedCell();
    if (!sc) return;
    this.addFindingStatement = '';
    this.addFindingStance = '';
    this.addFindingQuoteId = '';
    this.addFindingQuoteText = '';
    this.addFindingQuotes = [{ quoteId: '', text: '' }];
    this.cellSourceQuotes.set([]);
    this.addingFindingOpen.set(true);
    const quotes = await this.loadCellSourceQuotes(sc.sourceId);
    if (this.addingFindingOpen() && quotes.length === 1 && !this.addFindingQuotes[0].text) {
      this.addFindingQuotes[0].quoteId = String(quotes[0]['id']);
      this.addFindingQuoteId = String(quotes[0]['id']);
    }
  }

  async submitAddFinding(): Promise<void> {
    const sc = this.store.selectedCell();
    if (!sc) return;
    const quotes = this.addFindingQuotes.filter((q) => Boolean(q.quoteId.trim() || q.text.trim()));
    await this.store.submitAddFinding(
      sc,
      {
        statement: this.addFindingStatement,
        stance: this.addFindingStance,
        quoteId: quotes[0]?.quoteId ?? this.addFindingQuoteId,
        quoteText: quotes[0]?.text ?? this.addFindingQuoteText,
        quotes,
      },
      () => {
        this.addingFindingOpen.set(false);
        this.addFindingStatement = '';
        this.addFindingStance = '';
        this.addFindingQuoteId = '';
        this.addFindingQuoteText = '';
        this.addFindingQuotes = [{ quoteId: '', text: '' }];
      },
    );
  }

  openRejectTarget(key: string): void {
    this.rejectTarget.set(key);
    this.rejectNote = '';
    this.confirmDeleteCellKey.set('');
  }

  cancelReject(): void {
    this.rejectTarget.set('');
    this.rejectNote = '';
  }

  requestDeleteCell(key: string): void {
    this.confirmDeleteCellKey.set(key);
    this.rejectTarget.set('');
  }

  async approveProfileCell(): Promise<void> {
    const sc = this.store.selectedCell();
    if (sc) await this.store.approveProfileCell(sc.sourceId, sc.colKey);
  }

  async approveFinding(fid: string): Promise<void> {
    await this.store.approveFinding(fid);
  }

  async executeReject(kind: 'profile' | 'finding', id: string): Promise<void> {
    if (kind === 'profile') {
      const sc = this.store.selectedCell();
      if (sc) await this.store.rejectProfileCell(sc.sourceId, sc.colKey, this.rejectNote, () => this.cancelReject());
    } else {
      await this.store.rejectFinding(id, this.rejectNote, () => this.cancelReject());
    }
  }

  async executeDelete(kind: 'profile' | 'finding', id: string): Promise<void> {
    const clearConfirm = () => {
      this.cancelReject();
      this.confirmDeleteCellKey.set('');
    };
    if (kind === 'profile') {
      const sc = this.store.selectedCell();
      if (sc) await this.store.deleteProfileCell(sc.sourceId, sc.colKey, clearConfirm);
    } else {
      await this.store.deleteFindingCell(id, clearConfirm);
    }
  }

  profileCellQuote(pcell: Record<string, unknown> | null): Record<string, unknown> | null {
    const q = asRecord(pcell?.['quote']);
    return q && String(q['text'] ?? '').trim() ? q : null;
  }

  itemQuotes(f: Record<string, unknown>): Record<string, unknown>[] {
    return (f['quotes'] as Record<string, unknown>[] | undefined) ?? [];
  }

  itemCritiques(f: Record<string, unknown>): Record<string, unknown>[] {
    return (f['critiques'] as Record<string, unknown>[] | undefined) ?? [];
  }
}

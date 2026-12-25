import { Component, input, output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { CheckBadgeComponent } from '../../shared/check-badge.component';
import { OwnerBadgeComponent } from '../../shared/owner-badge.component';
import { BlindCellInfo, SelectedCell } from './review-helpers';
import { REVIEWS_SHARED_STYLES } from './reviews-shared.styles';

@Component({
  selector: 'lk-review-cell-inspector',
  standalone: true,
  imports: [FormsModule, OwnerBadgeComponent, CheckBadgeComponent],
  template: `
    @let sc = selectedCell();
    <aside class="card inspector-drawer" aria-label="Cell Inspector">
      <div class="row between mb-sm inspector-head">
        <div class="grow">
          <h3 class="inspector-title">Cell Inspector</h3>
          <div class="row">
            <button type="button" class="link-btn" (click)="openSource.emit({ slug: sc.sourceSlug })">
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
          (click)="close.emit()"
        >✕</button>
      </div>

      @if (sc.colKind === 'profile') {
        @let pcell = profileCell();
        @let pKey = 'profile:' + sc.sourceId + ':' + sc.colKey;
        @if (editingProfileCell()) {
          <form class="stack edit-box" (ngSubmit)="saveProfileCellEdit.emit()">
            <label class="field">
              <span class="label">{{ sc.colLabel }}</span>
              <textarea
                [ngModel]="profileEditValue()"
                (ngModelChange)="profileEditValueChange.emit($event)"
                name="profEditVal"
                rows="3"
                placeholder="Enter value for {{ sc.colLabel }}…"
                required
              ></textarea>
            </label>
            <div class="row">
              <button type="submit" class="primary sm" [disabled]="!profileEditValue().trim() || mutating()">
                {{ mutating() ? 'Saving…' : 'Save value' }}
              </button>
              <button type="button" class="ghost sm" [disabled]="mutating()" (click)="cancelEditProfileCell.emit()">
                Cancel
              </button>
            </div>
          </form>
        } @else if (pcell) {
          <div class="stack">
            <div class="prose">{{ pcell['value'] }}</div>
            <div class="row">
              <lk-owner-badge [owner]="String(pcell['owner'] || 'agent')" />
              <lk-check-badge [state]="String(pcell['check_state'] || 'unchecked')" />
              @if (pcell['quote_id']) {
                <button
                  type="button"
                  class="link-btn quote-link"
                  (click)="openQuoteRef.emit({ sourceSlug: sc.sourceSlug, quoteId: String(pcell['quote_id']) })"
                >
                  View verbatim quote →
                </button>
              }
            </div>
            @if (pcell['check_note']) {
              <div class="muted sub-meta">
                {{ pcell['check_state'] === 'rejected' ? 'Rejection note:' : 'Note:' }} {{ pcell['check_note'] }}
              </div>
            }
            <div class="row">
              @if (pcell['owner'] !== 'human' || pcell['check_state'] !== 'checked') {
                <button type="button" class="primary sm" [disabled]="mutating()" (click)="approveProfileCell.emit()">
                  ✓ Approve
                </button>
              }
              <button type="button" class="sm" [disabled]="mutating()" (click)="startEditProfileCell.emit()">
                Edit
              </button>
              @if (pcell['check_state'] !== 'rejected') {
                <button type="button" class="danger sm" [disabled]="mutating()" (click)="openRejectTarget.emit(pKey)">
                  ✗ Reject
                </button>
              }
              @if (confirmDeleteCellKey() === pKey) {
                <span class="danger-text sub-meta">Delete profile field from this paper (affects all reviews)?</span>
                <button type="button" class="danger sm" [disabled]="mutating()" (click)="deleteProfileCell.emit()">
                  Confirm delete
                </button>
                <button type="button" class="ghost sm" [disabled]="mutating()" (click)="cancelDeleteCell.emit()">
                  Cancel
                </button>
              } @else {
                <button type="button" class="ghost sm danger-text" [disabled]="mutating()" (click)="requestDeleteCell.emit(pKey)">
                  Delete
                </button>
              }
            </div>
            @if (rejectTarget() === pKey) {
              <form class="stack inline-reject" (ngSubmit)="rejectProfileCell.emit()">
                <input
                  type="text"
                  [ngModel]="rejectNote()"
                  (ngModelChange)="rejectNoteChange.emit($event)"
                  name="pnote"
                  placeholder="Rejection reason (required)…"
                  required
                />
                <div class="row">
                  <button
                    type="submit"
                    class="danger sm"
                    [disabled]="!rejectNote().trim() || mutating()"
                  >
                    Confirm Reject
                  </button>
                  <button type="button" class="ghost sm" (click)="cancelReject.emit()">Cancel</button>
                </div>
              </form>
            }
          </div>
        } @else {
          <div class="stack">
            <p class="muted mb-0">No value extracted for <strong>{{ sc.colLabel }}</strong> yet.</p>
            <div class="row">
              <button type="button" class="primary sm" (click)="startEditProfileCell.emit()">
                + Add value
              </button>
            </div>
          </div>
        }
      } @else {
        @let fcells = findingCells();
        @if (fcells.length === 0) {
          <p class="muted mb-sm">No findings extracted for <strong>{{ sc.colLabel }}</strong> yet.</p>
        } @else {
          <div class="stack mb-sm">
            @for (f of fcells; track f['id']) {
              @let fid = String(f['id']);
              <div class="finding-box">
                @if (editingFindingId() === fid) {
                  <form class="stack" (ngSubmit)="saveFindingEdit.emit(fid)">
                    <label class="field">
                      <span class="label">Statement</span>
                      <textarea
                        [ngModel]="editFindingStatement()"
                        (ngModelChange)="editFindingStatementChange.emit($event)"
                        name="efStmt"
                        rows="3"
                        required
                      ></textarea>
                    </label>
                    <label class="field">
                      <span class="label">Stance</span>
                      <select
                        [ngModel]="editFindingStance()"
                        (ngModelChange)="editFindingStanceChange.emit($event)"
                        name="efStance"
                      >
                        <option value="">Unspecified</option>
                        <option value="supports">supports</option>
                        <option value="contests">contests</option>
                        <option value="mixed">mixed</option>
                      </select>
                    </label>
                    <div class="row">
                      <button type="submit" class="primary sm" [disabled]="!editFindingStatement().trim() || mutating()">
                        {{ mutating() ? 'Saving…' : 'Save changes' }}
                      </button>
                      <button type="button" class="ghost sm" [disabled]="mutating()" (click)="cancelEditFinding.emit()">
                        Cancel
                      </button>
                    </div>
                  </form>
                } @else {
                  <div class="prose mb-xs">{{ f['statement'] }}</div>
                  <div class="row mb-xs">
                    <span class="mono muted">{{ fid }}</span>
                    @if (f['stance']) {
                      <span class="chip">{{ f['stance'] }}</span>
                    }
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
                    <div class="quote-snippet">
                      <span class="prose-sm">“{{ q['text'] }}”</span>
                      <button
                        type="button"
                        class="link-btn quote-link"
                        (click)="openQuoteObj.emit({ sourceSlug: sc.sourceSlug, quote: q })"
                      >
                        View on PDF@if (q['page']) { (p. {{ q['page'] }})} →
                      </button>
                    </div>
                  }

                  @if (appraisal()) {
                    @for (c of itemCritiques(f); track c['id']) {
                      <p class="prose-sm critique">Critique ({{ c['owner'] === 'human' ? 'yours' : 'AI' }}): {{ c['note'] }}</p>
                    }
                  }

                  <div class="row mt-xs">
                    @if (f['owner'] !== 'human' || (f['effective_check_state'] || f['check_state']) !== 'checked') {
                      <button type="button" class="primary sm" [disabled]="mutating()" (click)="approveFinding.emit(fid)">
                        ✓ Approve
                      </button>
                    }
                    <button type="button" class="sm" [disabled]="mutating()" (click)="startEditFinding.emit(f)">
                      Edit
                    </button>
                    <button type="button" class="ghost sm" (click)="openFindingInCheck.emit(fid)">
                      Check view
                    </button>
                    @if (f['check_state'] !== 'rejected' && !f['retracted']) {
                      <button type="button" class="danger sm" [disabled]="mutating()" (click)="openRejectTarget.emit('item:' + fid)">
                        ✗ Reject
                      </button>
                    }
                    @if (confirmDeleteCellKey() === 'item:' + fid) {
                      <span class="danger-text sub-meta">Delete finding everywhere?</span>
                      <button type="button" class="danger sm" [disabled]="mutating()" (click)="deleteFindingCell.emit(fid)">
                        Confirm delete
                      </button>
                      <button type="button" class="ghost sm" [disabled]="mutating()" (click)="cancelDeleteCell.emit()">
                        Cancel
                      </button>
                    } @else {
                      <button type="button" class="ghost sm danger-text" [disabled]="mutating()" (click)="requestDeleteCell.emit('item:' + fid)">
                        Delete
                      </button>
                    }
                  </div>

                  @if (rejectTarget() === 'item:' + fid) {
                    <form class="stack inline-reject mt-xs" (ngSubmit)="rejectFinding.emit(fid)">
                      <input
                        type="text"
                        [ngModel]="rejectNote()"
                        (ngModelChange)="rejectNoteChange.emit($event)"
                        [name]="'fnote_' + fid"
                        placeholder="Rejection reason (required)…"
                        required
                      />
                      <div class="row">
                        <button
                          type="submit"
                          class="danger sm"
                          [disabled]="!rejectNote().trim() || mutating()"
                        >
                          Confirm Reject
                        </button>
                        <button type="button" class="ghost sm" (click)="cancelReject.emit()">Cancel</button>
                      </div>
                    </form>
                  }
                }
              </div>
            }
          </div>
        }

        <!-- Add Finding Manually in Cell (U6-8) -->
        @if (addingFindingOpen()) {
          <form class="stack edit-box" (ngSubmit)="submitAddFinding.emit()">
            <strong class="small-h">Add finding for {{ sc.colLabel }}</strong>
            <label class="field">
              <span class="label">Finding statement</span>
              <textarea
                [ngModel]="addFindingStatement()"
                (ngModelChange)="addFindingStatementChange.emit($event)"
                name="afStmt"
                rows="2"
                placeholder="State the finding from this paper…"
                required
              ></textarea>
            </label>
            <label class="field">
              <span class="label">Stance (optional)</span>
              <select
                [ngModel]="addFindingStance()"
                (ngModelChange)="addFindingStanceChange.emit($event)"
                name="afStance"
              >
                <option value="">Unspecified</option>
                <option value="supports">supports</option>
                <option value="contests">contests</option>
                <option value="mixed">mixed</option>
              </select>
            </label>
            @if (cellSourceQuotes().length > 0) {
              <label class="field">
                <span class="label">Existing quote from this source</span>
                <select
                  [ngModel]="addFindingQuoteId()"
                  (ngModelChange)="addFindingQuoteIdChange.emit($event)"
                  name="afQuoteId"
                >
                  <option value="">— Or paste a new verbatim passage below —</option>
                  @for (q of cellSourceQuotes(); track q['id']) {
                    <option [value]="String(q['id'])">
                      {{ q['page'] ? 'p.' + q['page'] + ' · ' : '' }}{{ String(q['text'] || '').slice(0, 90) }}
                    </option>
                  }
                </select>
              </label>
            }
            @if (!addFindingQuoteId()) {
              <label class="field">
                <span class="label">Verbatim backing passage (required if no quote selected)</span>
                <textarea
                  [ngModel]="addFindingQuoteText()"
                  (ngModelChange)="addFindingQuoteTextChange.emit($event)"
                  name="afQuoteText"
                  rows="2"
                  placeholder="Paste exact verbatim text from the source…"
                ></textarea>
              </label>
            }
            <div class="row">
              <button
                type="submit"
                class="primary sm"
                [disabled]="!addFindingStatement().trim() || (!addFindingQuoteId() && !addFindingQuoteText().trim()) || mutating()"
              >
                {{ mutating() ? 'Saving…' : 'Save finding' }}
              </button>
              <button type="button" class="ghost sm" [disabled]="mutating()" (click)="cancelAddFinding.emit()">
                Cancel
              </button>
            </div>
          </form>
        } @else {
          <div class="row">
            <button type="button" class="sm" (click)="openAddFindingForm.emit()">
              + Add finding
            </button>
          </div>
        }
      }

      <!-- Second Reader (Blind) Side-by-Side Comparison (U6-9) -->
      @if (blindCell(); as blind) {
        <div class="blind-box mt-sm">
          <div class="row between mb-xs">
            <strong class="small-h">Second Reader (Blind)</strong>
            @if (blind.stance) {
              <span class="chip">{{ blind.stance }}</span>
            }
          </div>
          @if (blind.value) {
            <div class="prose-sm mb-xs">{{ blind.value }}</div>
          } @else if (blind.stance) {
            <div class="muted sub-meta">Recorded stance: <strong>{{ blind.stance }}</strong></div>
          }
          @if (blind.quote) {
            <div class="quote-snippet">
              <span class="prose-sm">“{{ blind.quote }}”</span>
              <button
                type="button"
                class="link-btn quote-link"
                (click)="openSource.emit({ slug: sc.sourceSlug, opts: { quote: blind.quote } })"
              >
                View in source →
              </button>
            </div>
          }
        </div>
      }
    </aside>
  `,
  styles: [
    REVIEWS_SHARED_STYLES,
    `
      :host {
        display: block;
        position: sticky;
        top: 0.75rem;
      }
      .inspector-drawer {
        position: sticky;
        top: 0.75rem;
        max-height: calc(100vh - 110px);
        overflow-y: auto;
        border-color: var(--accent);
        margin-bottom: 0;
      }
      @media (max-width: 960px) {
        :host {
          position: static;
        }
        .inspector-drawer {
          position: static;
          max-height: none;
        }
      }
      .inspector-head { align-items: flex-start; }
      .inspector-title { margin: 0 0 0.2rem; font-size: 1rem; }
      .danger-text { color: var(--danger-fg); }
      .edit-box {
        padding: 0.65rem 0.75rem;
        border: 1px solid var(--border);
        border-radius: var(--radius-sm);
        background: var(--surface-2);
      }
      .blind-box {
        padding: 0.65rem 0.8rem;
        border: 1px solid var(--warn-fg);
        border-radius: var(--radius-sm);
        background: var(--warn-bg);
      }
      .finding-box {
        padding: 0.75rem 0.9rem;
        border: 1px solid var(--border);
        border-radius: var(--radius-sm);
        background: var(--bg);
      }
      .quote-snippet {
        margin-top: 0.4rem;
        padding: 0.4rem 0.65rem;
        border-left: 2px solid var(--border-strong);
        background: var(--surface);
        font-size: 0.86rem;
        display: flex;
        flex-direction: column;
        gap: 0.2rem;
      }
      .quote-link { font-size: 0.8rem; color: var(--accent); align-self: flex-start; }
      .inline-reject { padding: 0.5rem; background: var(--surface-2); border-radius: var(--radius-sm); }
    `,
  ],
})
export class ReviewCellInspectorComponent {
  readonly String = String;
  readonly Boolean = Boolean;

  readonly selectedCell = input.required<SelectedCell>();
  readonly profileCell = input<Record<string, unknown> | null>(null);
  readonly findingCells = input<Record<string, unknown>[]>([]);
  readonly blindCell = input<BlindCellInfo | null>(null);
  readonly appraisal = input<boolean>(false);
  readonly mutating = input<boolean>(false);
  readonly cellSourceQuotes = input<Record<string, unknown>[]>([]);

  readonly editingProfileCell = input<boolean>(false);
  readonly profileEditValue = input<string>('');
  readonly editingFindingId = input<string>('');
  readonly editFindingStatement = input<string>('');
  readonly editFindingStance = input<string>('');
  readonly addingFindingOpen = input<boolean>(false);
  readonly addFindingStatement = input<string>('');
  readonly addFindingStance = input<string>('');
  readonly addFindingQuoteId = input<string>('');
  readonly addFindingQuoteText = input<string>('');
  readonly rejectTarget = input<string>('');
  readonly rejectNote = input<string>('');
  readonly confirmDeleteCellKey = input<string>('');

  readonly profileEditValueChange = output<string>();
  readonly editFindingStatementChange = output<string>();
  readonly editFindingStanceChange = output<string>();
  readonly addFindingStatementChange = output<string>();
  readonly addFindingStanceChange = output<string>();
  readonly addFindingQuoteIdChange = output<string>();
  readonly addFindingQuoteTextChange = output<string>();
  readonly rejectNoteChange = output<string>();

  readonly close = output<void>();
  readonly openSource = output<{ slug: string; opts?: { quote?: string } }>();
  readonly openQuoteRef = output<{ sourceSlug: string; quoteId: string }>();
  readonly openQuoteObj = output<{ sourceSlug: string; quote: Record<string, unknown> }>();
  readonly openFindingInCheck = output<string>();

  readonly approveProfileCell = output<void>();
  readonly startEditProfileCell = output<void>();
  readonly cancelEditProfileCell = output<void>();
  readonly saveProfileCellEdit = output<void>();
  readonly rejectProfileCell = output<void>();
  readonly deleteProfileCell = output<void>();

  readonly approveFinding = output<string>();
  readonly startEditFinding = output<Record<string, unknown>>();
  readonly cancelEditFinding = output<void>();
  readonly saveFindingEdit = output<string>();
  readonly rejectFinding = output<string>();
  readonly deleteFindingCell = output<string>();

  readonly openAddFindingForm = output<void>();
  readonly cancelAddFinding = output<void>();
  readonly submitAddFinding = output<void>();

  readonly openRejectTarget = output<string>();
  readonly cancelReject = output<void>();
  readonly requestDeleteCell = output<string>();
  readonly cancelDeleteCell = output<void>();

  itemQuotes(f: Record<string, unknown>): Record<string, unknown>[] {
    return (f['quotes'] as Record<string, unknown>[] | undefined) ?? [];
  }

  itemCritiques(f: Record<string, unknown>): Record<string, unknown>[] {
    return (f['critiques'] as Record<string, unknown>[] | undefined) ?? [];
  }
}

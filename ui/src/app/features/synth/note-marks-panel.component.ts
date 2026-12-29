import { Component, inject, input, output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { CiteModalService } from '../../core/cite-modal.service';
import { FocusTrapDirective } from '../../core/focus-trap';

export interface MarkReceipt {
  label: string;
  target: string;
  quoteId?: string;
  itemId?: string;
  sourceRef?: string;
  page?: number;
  quoteText?: string;
}

export function markStatus(mk: Record<string, unknown>): string {
  return mk['stale'] ? 'stale' : String(mk['mark'] ?? mk['status'] ?? 'not_found').toLowerCase().trim();
}

export function formatMarkLabel(status: string): string {
  return status.replace(/_/g, ' ');
}

export function isClaimExtractable(status: string): boolean {
  return status === 'supported' || status === 'implied' || status === 'partly';
}

export function extractMarkReceipts(mk: Record<string, unknown>): MarkReceipt[] {
  const out: MarkReceipt[] = [];
  const seen = new Set<string>();
  const itemIdOf = (val: string): string | undefined => (/^(fn|fa|sf|mo)-/i.test(val) ? val : undefined);
  const quoteIdOf = (val: string): string | undefined => (/^q-/i.test(val) ? val : undefined);
  const pushTarget = (target: string, label?: string, extra?: Partial<MarkReceipt>) => {
    const clean = target.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    out.push({
      label: label || clean,
      target: clean,
      quoteId: extra?.quoteId ?? quoteIdOf(clean),
      itemId: extra?.itemId ?? itemIdOf(clean),
      ...extra,
    });
  };

  const rawQuotes = mk['quotes'];
  if (Array.isArray(rawQuotes)) {
    for (const q of rawQuotes) {
      if (typeof q === 'string') {
        pushTarget(q, q, { quoteId: quoteIdOf(q), itemId: itemIdOf(q) });
      } else if (q && typeof q === 'object') {
        const obj = q as Record<string, unknown>;
        const qid = String(obj['quote_id'] ?? obj['id'] ?? '').trim();
        const srcRef = String(obj['source_id'] ?? obj['source_slug'] ?? obj['slug'] ?? obj['source'] ?? '').trim();
        const displaySrc = String(obj['source_slug'] ?? obj['slug'] ?? obj['source_id'] ?? obj['source'] ?? '').trim();
        const page = obj['page'] ? Number(obj['page']) : undefined;
        const qtxt = String(obj['text'] ?? obj['quote'] ?? '').trim();
        if (qid) {
          pushTarget(qid, qid, { quoteId: qid, sourceRef: srcRef || undefined, page, quoteText: qtxt || undefined });
        } else if (srcRef) {
          const target = page ? `${srcRef}#p${page}` : srcRef;
          const lbl = page ? `${displaySrc || srcRef} p.${page}` : (displaySrc || srcRef);
          const dedupeKey = qtxt ? `${target}::${qtxt.slice(0, 60)}` : target;
          if (!seen.has(dedupeKey)) {
            seen.add(dedupeKey);
            out.push({ label: lbl, target, sourceRef: srcRef, page, quoteText: qtxt || undefined });
          }
        }
      }
    }
  }

  for (const key of ['quote_ids', 'citations', 'receipts', 'items', 'sources']) {
    const arr = mk[key];
    if (!Array.isArray(arr)) continue;
    for (const entry of arr) {
      if (typeof entry === 'string') {
        pushTarget(entry, entry, { quoteId: quoteIdOf(entry), itemId: itemIdOf(entry) });
      } else if (entry && typeof entry === 'object') {
        const obj = entry as Record<string, unknown>;
        const t = String(obj['target'] ?? obj['id'] ?? '').trim();
        const lbl = String(obj['label'] ?? t).trim();
        const srcRef = String(obj['source_id'] ?? obj['source_slug'] ?? obj['slug'] ?? obj['source'] ?? '').trim();
        const page = obj['page'] ? Number(obj['page']) : undefined;
        const qtxt = String(obj['text'] ?? obj['quote'] ?? '').trim();
        if (t) {
          pushTarget(t, lbl, {
            quoteId: quoteIdOf(t),
            itemId: itemIdOf(t),
            sourceRef: srcRef || undefined,
            page,
            quoteText: qtxt || undefined,
          });
        }
      }
    }
  }

  const why = String(mk['why'] ?? '');
  for (const m of why.matchAll(/\[\[([^\]]+)\]\]/g)) {
    const raw = m[1].split('|')[0].trim();
    pushTarget(raw, raw, { quoteId: quoteIdOf(raw), itemId: itemIdOf(raw) });
  }
  for (const m of why.matchAll(/\b((?:fn|fa|sf|mo|rq|q)-[a-z0-9_-]{4,})\b/gi)) {
    const id = m[1];
    pushTarget(id, id, { quoteId: quoteIdOf(id), itemId: itemIdOf(id) });
  }

  return out;
}

export function formatMarkEvidenceSummary(mk: Record<string, unknown>): string {
  const receipts = extractMarkReceipts(mk);
  const quoteCount = receipts.filter((r) => Boolean(r.quoteId || (r.sourceRef && r.quoteText))).length;
  const itemCount = new Set(receipts.map((r) => r.itemId).filter(Boolean)).size;
  const parts: string[] = [];
  if (quoteCount > 0) parts.push(`${quoteCount} ${quoteCount === 1 ? 'quote' : 'quotes'}`);
  if (itemCount > 0) parts.push(`${itemCount} ${itemCount === 1 ? 'backing finding' : 'backing findings'}`);
  if (parts.length === 0) return 'No verbatim quotes or backing findings attached to this mark.';
  return `Will attach: ${parts.join(' · ')}`;
}

@Component({
  selector: 'lk-note-marks-panel',
  standalone: true,
  imports: [FormsModule, FocusTrapDirective],
  template: `
    <section class="marks-panel" [class.marks-collapsed]="collapsed()" aria-label="Point-check marks">
      <div class="marks-head">
        <div class="marks-head-left">
          <button
            type="button"
            class="ghost sm marks-toggle-btn"
            [attr.aria-expanded]="!collapsed()"
            (click)="toggleCollapsed.emit()"
            [title]="collapsed() ? 'Expand point-check marks' : 'Collapse point-check marks'"
          >
            {{ collapsed() ? '▸' : '▾' }}
          </button>
          <div>
            <h2>Point-Check Marks</h2>
            @if (!collapsed()) {
              <p class="muted marks-sub">
                Statements evaluated against your workspace library. Your note text is never modified.
              </p>
            }
          </div>
        </div>
        <div class="marks-summary">
          @for (s of markCounts(); track s.status) {
            <span class="mark-badge" [attr.data-status]="s.status">
              {{ formatMarkLabel(s.status) }} · {{ s.count }}
            </span>
          }
        </div>
      </div>

      @if (!collapsed()) {
        <div class="marks-list">
          @for (mk of marks(); track $index) {
            <article class="mark-card">
              <div class="mark-card-top">
                <span class="mark-badge" [attr.data-status]="markStatus(mk)">
                  {{ formatMarkLabel(markStatus(mk)) }}
                </span>
                <div class="mark-statement prose">{{ mk['text'] }}</div>
              </div>

              @if (mk['why']) {
                <p class="mark-why">{{ mk['why'] }}</p>
              }

              @if (markReceipts(mk).length > 0) {
                <div class="receipts-row">
                  <span class="muted receipts-label">Receipts:</span>
                  @for (r of markReceipts(mk); track $index) {
                    <button
                      type="button"
                      class="receipt-chip mono"
                      (click)="openReceipt.emit(r)"
                      [title]="r.quoteText || 'Inspect ' + r.target"
                    >
                      {{ r.label }}
                    </button>
                  }
                </div>
              }

              <div class="mark-actions">
                @if (isClaimExtractable(markStatus(mk))) {
                  <button type="button" class="ghost sm" (click)="openExtractForm.emit({ index: $index, mark: mk })">
                    Extract claim…
                  </button>
                }
                @if (markStatus(mk) === 'not_found') {
                  <button type="button" class="ghost sm" (click)="openQuestionForm.emit({ index: $index, mark: mk })">
                    Propose question
                  </button>
                }
                @if (markStatus(mk) === 'contradicted') {
                  <button type="button" class="ghost sm" (click)="openDevilsAdvocate.emit(mk)">
                    Devil's advocate →
                  </button>
                }
                @if (createdFromMark()[$index]; as createdId) {
                  <button type="button" class="created-pill mono" (click)="citeModal.openItem(createdId)">
                    Saved {{ createdId }} ✓
                  </button>
                }
              </div>

              @if (activeMarkForm()?.index === $index && activeMarkForm()?.mode === 'claim') {
                <form
                  class="mark-mini-form"
                  lkFocusTrap
                  [trapEscape]="true"
                  (escapeClose)="closeMarkForm.emit()"
                  (ngSubmit)="submitExtractedClaim.emit({ index: $index, mark: mk })"
                >
                  <div class="mini-head">
                    <strong>Extract human-owned claim (✓)</strong>
                    <button type="button" class="ghost sm" (click)="closeMarkForm.emit()">Cancel</button>
                  </div>
                  <div class="muted mini-evidence-note">{{ markEvidenceSummary(mk) }}</div>
                  <textarea
                    [ngModel]="markFormStatement()"
                    (ngModelChange)="markFormStatementChange.emit($event)"
                    name="claimStmt"
                    rows="2"
                    placeholder="Claim statement…"
                    required
                    data-autofocus
                  ></textarea>
                  <div class="row between">
                    <input
                      type="text"
                      [ngModel]="markFormContext()"
                      (ngModelChange)="markFormContextChange.emit($event)"
                      name="claimCtx"
                      placeholder="Scope or origin context (optional)"
                      class="grow"
                    />
                    <button type="submit" class="primary sm" [disabled]="!markFormStatement().trim() || markFormBusy()">
                      {{ markFormBusy() ? 'Saving…' : 'Create claim ✓' }}
                    </button>
                  </div>
                </form>
              }

              @if (activeMarkForm()?.index === $index && activeMarkForm()?.mode === 'question') {
                <form
                  class="mark-mini-form"
                  lkFocusTrap
                  [trapEscape]="true"
                  (escapeClose)="closeMarkForm.emit()"
                  (ngSubmit)="submitProposedQuestion.emit($index)"
                >
                  <div class="mini-head">
                    <strong>Propose research question (rq-)</strong>
                    <button type="button" class="ghost sm" (click)="closeMarkForm.emit()">Cancel</button>
                  </div>
                  <textarea
                    [ngModel]="markFormStatement()"
                    (ngModelChange)="markFormStatementChange.emit($event)"
                    name="rqStmt"
                    rows="2"
                    placeholder="Research question…"
                    required
                    data-autofocus
                  ></textarea>
                  <div class="row between">
                    <input
                      type="text"
                      [ngModel]="markFormContext()"
                      (ngModelChange)="markFormContextChange.emit($event)"
                      name="rqCtx"
                      placeholder="Expected answer or note context (optional)"
                      class="grow"
                    />
                    <button type="submit" class="primary sm" [disabled]="!markFormStatement().trim() || markFormBusy()">
                      {{ markFormBusy() ? 'Creating…' : 'Create question' }}
                    </button>
                  </div>
                </form>
              }
            </article>
          }
        </div>
      }
    </section>
  `,
  styles: [`
    .marks-panel { flex: 0 0 auto; border-top: 1px solid var(--border); background: var(--bg); padding: 1.2rem 1.6rem 2.2rem; }
    .marks-panel.marks-collapsed { padding: 0.6rem 1.6rem; }
    .marks-head {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 0.85rem;
      flex-wrap: wrap;
      margin-bottom: 0.85rem;
      max-width: 900px;
    }
    .marks-collapsed .marks-head { margin-bottom: 0; align-items: center; }
    .marks-head-left { display: flex; align-items: flex-start; gap: 0.45rem; }
    .marks-collapsed .marks-head-left { align-items: center; }
    .marks-toggle-btn { min-width: 24px; min-height: 24px; padding: 0 0.25rem; font-size: 0.85rem; }
    .mini-evidence-note { font-size: 0.76rem; }
    .marks-sub { margin: 0.15rem 0 0; font-size: 0.82rem; }
    .marks-summary { display: flex; flex-wrap: wrap; gap: 0.35rem; }
    .marks-list { display: flex; flex-direction: column; gap: 0.7rem; max-width: 900px; }
    .mark-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 0.85rem 1rem;
      box-shadow: var(--shadow-sm);
      display: flex;
      flex-direction: column;
      gap: 0.45rem;
    }
    .mark-card-top { display: flex; align-items: flex-start; gap: 0.6rem; }
    .mark-statement { font-size: 0.94rem; line-height: 1.5; color: var(--text); }
    .mark-badge {
      flex: 0 0 auto;
      display: inline-flex;
      align-items: center;
      padding: 0.1rem 0.48rem;
      border-radius: 999px;
      font-size: 0.72rem;
      font-weight: 600;
      text-transform: capitalize;
      background: var(--surface-2);
      color: var(--muted);
      border: 1px solid var(--border);
    }
    .mark-badge[data-status='supported'] { background: var(--ok-bg); color: var(--ok-fg); border-color: transparent; }
    .mark-badge[data-status='implied'] { background: var(--accent-soft); color: var(--accent); border-color: transparent; }
    .mark-badge[data-status='partly'] { background: var(--warn-bg); color: var(--warn-fg); border-color: transparent; }
    .mark-badge[data-status='not_found'] { background: var(--surface-2); color: var(--muted); border-color: var(--border); }
    .mark-badge[data-status='contradicted'] { background: var(--danger-bg); color: var(--danger-fg); border-color: transparent; }
    .mark-badge[data-status='stale'] { background: var(--stale-bg); color: var(--stale-fg); border-color: transparent; }
    .mark-why { margin: 0; font-size: 0.85rem; color: var(--muted); line-height: 1.5; }
    .receipts-row { display: flex; align-items: center; flex-wrap: wrap; gap: 0.35rem; }
    .receipts-label { font-size: 0.75rem; }
    .receipt-chip {
      min-height: 22px;
      padding: 0.08rem 0.46rem;
      border-radius: 999px;
      font-size: 0.74rem;
      background: var(--accent-soft);
      color: var(--accent);
      border: 1px solid var(--border);
    }
    .receipt-chip:hover { background: var(--accent); color: var(--accent-ink); border-color: var(--accent); }
    .mark-actions { display: flex; align-items: center; gap: 0.4rem; flex-wrap: wrap; padding-top: 0.1rem; }
    .created-pill {
      min-height: 24px;
      padding: 0.1rem 0.48rem;
      border-radius: 999px;
      font-size: 0.74rem;
      background: var(--ok-bg);
      color: var(--ok-fg);
      border: 1px solid transparent;
    }
    .mark-mini-form {
      margin-top: 0.2rem;
      padding: 0.7rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--bg);
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
    }
    .mini-head { display: flex; align-items: center; justify-content: space-between; font-size: 0.84rem; }
  `],
})
export class NoteMarksPanelComponent {
  readonly citeModal = inject(CiteModalService);
  readonly markStatus = markStatus;
  readonly formatMarkLabel = formatMarkLabel;
  readonly isClaimExtractable = isClaimExtractable;
  readonly markReceipts = extractMarkReceipts;
  readonly markEvidenceSummary = formatMarkEvidenceSummary;

  readonly marks = input<Record<string, unknown>[]>([]);
  readonly markCounts = input<Array<{ status: string; count: number }>>([]);
  readonly collapsed = input<boolean>(false);
  readonly activeMarkForm = input<{ index: number; mode: 'claim' | 'question' } | null>(null);
  readonly markFormStatement = input<string>('');
  readonly markFormContext = input<string>('');
  readonly markFormBusy = input<boolean>(false);
  readonly createdFromMark = input<Record<number, string>>({});

  readonly toggleCollapsed = output<void>();
  readonly openReceipt = output<MarkReceipt>();
  readonly openExtractForm = output<{ index: number; mark: Record<string, unknown> }>();
  readonly openQuestionForm = output<{ index: number; mark: Record<string, unknown> }>();
  readonly openDevilsAdvocate = output<Record<string, unknown>>();
  readonly closeMarkForm = output<void>();
  readonly markFormStatementChange = output<string>();
  readonly markFormContextChange = output<string>();
  readonly submitExtractedClaim = output<{ index: number; mark: Record<string, unknown> }>();
  readonly submitProposedQuestion = output<number>();
}

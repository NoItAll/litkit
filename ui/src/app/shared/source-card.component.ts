import { Component, computed, inject, input, output } from '@angular/core';
import { AbstractSegment } from '../core/abstract-preview';
import { ToastService } from '../core/toast.service';
import { PROFILE_FIELD_ORDER, asRecord, checkStateGlyph, labelProfileField, parseAuthors } from '../core/ui-utils';
import { OwnerBadgeComponent } from './owner-badge.component';

export interface SourceCardProfileEntry {
  key: string;
  label: string;
  value: string;
  owner: string;
  checkState: string;
}

export interface SourceCardPaperQuestion {
  id: string;
  question: string;
  owner: string;
  checkState: string;
}

export interface SourceCardView {
  id: string;
  slug: string;
  title: string;
  year: string;
  authors: string[];
  venue: string;
  doi: string;
  studyName: string;
  collections: string[];
  types: string[];
  cardSummary: string;
  cardMainResult: string;
  cardReadMode: string;
  cardOwner: string;
  cardOriginActor: string | null;
  cardOriginModel: string | null;
  cardApprovedAt: string | null;
  hasCardSummary: boolean;
  paperQuestions: SourceCardPaperQuestion[];
  profileEntries: SourceCardProfileEntry[];
}

const isInactiveRecord = (obj: Record<string, unknown>): boolean =>
  Boolean(obj['retracted']) || String(obj['check_state'] ?? '') === 'rejected';

/** Extract normalized, display-ready fields from a `/api/sources` record. */
export function extractSourceCardView(src: Record<string, unknown> | null | undefined): SourceCardView {
  const s = src ?? {};
  const slug = String(s['slug'] ?? '').trim();
  const title = String(s['title'] ?? '').trim() || slug || 'Untitled source';
  const rawYear = s['year'];
  const year = rawYear != null ? String(rawYear).trim() : '';

  const collections = Array.isArray(s['collections'])
    ? Array.from(new Set(s['collections'].map((c) => String(c ?? '').trim()).filter(Boolean)))
    : [];

  const types: string[] = [];
  const seenTypes = new Set<string>();
  if (Array.isArray(s['types'])) {
    for (const t of s['types']) {
      let lbl = '';
      if (typeof t === 'string') {
        lbl = t.trim();
      } else {
        const obj = asRecord(t);
        if (!obj || isInactiveRecord(obj)) continue;
        lbl = String(obj['label'] ?? obj['name'] ?? '').trim();
      }
      if (lbl && !seenTypes.has(lbl)) {
        seenTypes.add(lbl);
        types.push(lbl);
      }
    }
  }

  const card = asRecord(s['card']);
  const cardSummary = String(card?.['summary'] ?? '').trim();
  const cardMainResult = String(card?.['main_result'] ?? '').trim();

  const paperQuestions: SourceCardPaperQuestion[] = [];
  if (Array.isArray(s['paper_questions'])) {
    s['paper_questions'].forEach((q, i) => {
      const obj = asRecord(q);
      if (!obj || isInactiveRecord(obj)) return;
      const question = String(obj['question'] ?? obj['statement'] ?? '').trim();
      if (!question) return;
      paperQuestions.push({
        id: String(obj['id'] ?? `pq-${i}`),
        question,
        owner: String(obj['owner'] ?? 'agent'),
        checkState: String(obj['check_state'] ?? 'unchecked'),
      });
    });
  }

  const profileEntries: SourceCardProfileEntry[] = [];
  const profObj = asRecord(s['profile']);
  if (profObj) {
    const orderedKeys = [
      ...PROFILE_FIELD_ORDER.filter((k) => Object.prototype.hasOwnProperty.call(profObj, k)),
      ...Object.keys(profObj).filter((k) => !PROFILE_FIELD_ORDER.includes(k)).sort((a, b) => a.localeCompare(b)),
    ];
    for (const key of orderedKeys) {
      const rawVal = profObj[key];
      if (!rawVal) continue;
      if (typeof rawVal === 'string') {
        const value = rawVal.trim();
        if (value) profileEntries.push({ key, label: labelProfileField(key), value, owner: 'agent', checkState: 'unchecked' });
      } else {
        const obj = asRecord(rawVal);
        if (!obj || isInactiveRecord(obj)) continue;
        const value = String(obj['value'] ?? '').trim();
        if (value) {
          profileEntries.push({
            key,
            label: labelProfileField(key),
            value,
            owner: String(obj['owner'] ?? 'agent'),
            checkState: String(obj['check_state'] ?? 'unchecked'),
          });
        }
      }
    }
  }

  return {
    id: String(s['id'] ?? '').trim(),
    slug,
    title,
    year,
    authors: parseAuthors(s['authors']),
    venue: String(s['venue'] ?? '').trim(),
    doi: String(s['doi'] ?? '').trim(),
    studyName: String(s['study_name'] ?? '').trim(),
    collections,
    types,
    cardSummary,
    cardMainResult,
    cardReadMode: String(card?.['read_mode'] ?? '').trim(),
    cardOwner: String(s['card_owner'] ?? card?.['owner'] ?? 'agent').trim() || 'agent',
    cardOriginActor: s['card_origin_actor'] ? String(s['card_origin_actor']) : null,
    cardOriginModel: s['card_origin_model'] ? String(s['card_origin_model']) : null,
    cardApprovedAt: s['card_approved_at'] ? String(s['card_approved_at']) : null,
    hasCardSummary: Boolean(cardSummary || cardMainResult),
    paperQuestions,
    profileEntries,
  };
}

@Component({
  selector: 'lk-source-card',
  standalone: true,
  imports: [OwnerBadgeComponent],
  template: `
    @let v = view();
    <article class="card source-card stack" aria-label="Source card">
      <header class="row between sc-header">
        <div class="sc-head-main grow">
          <h3 class="sc-title">{{ v.title }}</h3>
          <div class="muted sc-sub">
            <span class="mono">{{ v.slug }}</span>
            @if (v.year) {
              <span> · {{ v.year }}</span>
            }
          </div>
        </div>
        @if (showClose()) {
          <button
            type="button"
            class="ghost sm icon-close-btn"
            aria-label="Close source card"
            title="Close (Esc)"
            (click)="closeCard.emit()"
          >✕</button>
        }
      </header>

      <div class="row sc-actions">
        <button type="button" class="primary sm" [disabled]="!v.slug" (click)="openReader.emit(v.slug)">
          {{ openLabel() }}
        </button>
      </div>

      @if (hasBibMeta()) {
        <section class="sc-section stack sc-meta">
          @if (v.authors.length > 0) {
            <div class="sc-meta-row">
              <span class="sc-meta-label">Authors</span>
              <span class="sc-meta-val">{{ v.authors.join(', ') }}</span>
            </div>
          }
          @if (v.venue) {
            <div class="sc-meta-row">
              <span class="sc-meta-label">Venue</span>
              <span class="sc-meta-val">{{ v.venue }}</span>
            </div>
          }
          @if (v.doi) {
            <div class="sc-meta-row">
              <span class="sc-meta-label">DOI</span>
              <span class="sc-meta-val sc-doi-row">
                <span class="mono sc-doi-text">{{ v.doi }}</span>
                <button
                  type="button"
                  class="ghost sm sc-copy-btn"
                  (click)="copyDoi(v.doi)"
                  aria-label="Copy DOI"
                  title="Copy DOI"
                >Copy</button>
              </span>
            </div>
          }
          @if (v.studyName) {
            <div class="sc-meta-row">
              <span class="sc-meta-label">Study</span>
              <span class="sc-meta-val">{{ v.studyName }}</span>
            </div>
          }
          @if (v.collections.length > 0 || v.types.length > 0) {
            <div class="row sc-chips">
              @for (col of v.collections; track col) {
                <span class="chip sc-chip-col">{{ col }}</span>
              }
              @for (typ of v.types; track typ) {
                <span class="chip muted sc-chip-type">{{ typ }}</span>
              }
            </div>
          }
        </section>
      }

      @if (v.hasCardSummary) {
        <section class="sc-section stack sc-summary-box">
          <div class="row between sc-sec-head">
            <h4 class="sc-sec-title">Paper Card</h4>
            <div class="row sc-sec-badges">
              @if (v.cardReadMode) {
                <span class="chip sc-read-mode">{{ v.cardReadMode }}</span>
              }
              <lk-owner-badge
                [owner]="v.cardOwner"
                [originActor]="v.cardOriginActor"
                [originModel]="v.cardOriginModel"
                [approvedAt]="v.cardApprovedAt"
              />
            </div>
          </div>
          @if (v.cardSummary) {
            <p class="prose-sm sc-body">{{ v.cardSummary }}</p>
          }
          @if (v.cardMainResult) {
            <div class="sc-main-result stack">
              <span class="sc-sub-label">Main result:</span>
              <span class="prose-sm">{{ v.cardMainResult }}</span>
            </div>
          }
        </section>
      }

      @if (v.paperQuestions.length > 0) {
        <section class="sc-section stack">
          <h4 class="sc-sec-title">Paper Aims / RQs</h4>
          <ul class="sc-rq-list stack">
            @for (pq of v.paperQuestions; track pq.id) {
              <li class="prose-sm">
                <span>{{ pq.question }}</span>
                @if (showStatusTag(pq.owner, pq.checkState)) {
                  <span
                    class="sc-status-tag"
                    [attr.data-state]="pq.checkState"
                    [title]="statusTitle(pq.owner, pq.checkState)"
                  >{{ statusTagText(pq.owner, pq.checkState) }}</span>
                }
              </li>
            }
          </ul>
        </section>
      }

      @if (v.profileEntries.length > 0) {
        <section class="sc-section stack">
          <h4 class="sc-sec-title">Extracted Profile</h4>
          <dl class="sc-profile-list stack">
            @for (entry of v.profileEntries; track entry.key) {
              <div class="sc-profile-row">
                <dt class="sc-profile-dt">{{ entry.label }}</dt>
                <dd class="sc-profile-dd">
                  <span>{{ entry.value }}</span>
                  @if (showStatusTag(entry.owner, entry.checkState)) {
                    <span
                      class="sc-status-tag"
                      [attr.data-state]="entry.checkState"
                      [title]="statusTitle(entry.owner, entry.checkState)"
                    >{{ statusTagText(entry.owner, entry.checkState) }}</span>
                  }
                </dd>
              </div>
            }
          </dl>
        </section>
      }

      @if (hasAbstract()) {
        <section class="sc-section stack">
          <h4 class="sc-sec-title">Abstract</h4>
          <p class="sc-abstract prose-sm">
            @if (hasHighlightedSegments()) {
              @for (seg of abstractSegments()!; track $index) {
                @if (seg.highlight) {
                  <mark class="abs-hl">{{ seg.text }}</mark>
                } @else {
                  <span>{{ seg.text }}</span>
                }
              }
            } @else {
              <span>{{ abstractText().trim() }}</span>
            }
          </p>
        </section>
      }
    </article>
  `,
  styles: [`
    :host { display: block; }
    .source-card { margin-bottom: 0; border-color: var(--accent); }
    .sc-header { align-items: flex-start; flex-wrap: nowrap; gap: 0.5rem; }
    .sc-title { margin: 0; font-size: 1rem; font-weight: 650; line-height: 1.32; text-transform: none; letter-spacing: -0.01em; color: var(--text); overflow-wrap: break-word; }
    .sc-sub { font-size: 0.78rem; margin-top: 0.2rem; }
    .sc-actions { gap: 0.5rem; }
    .sc-section { padding-top: 0.65rem; border-top: 1px solid var(--border); gap: 0.35rem; }
    .sc-sec-head { gap: 0.4rem; }
    .sc-sec-badges { gap: 0.3rem; }
    .sc-sec-title { margin: 0; font-size: 0.74rem; font-weight: 650; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); }
    .sc-meta { gap: 0.3rem; }
    .sc-meta-row { display: flex; gap: 0.5rem; align-items: baseline; font-size: 0.84rem; line-height: 1.4; }
    .sc-meta-label { flex: 0 0 58px; font-size: 0.75rem; font-weight: 600; color: var(--muted); }
    .sc-meta-val { flex: 1 1 auto; min-width: 0; color: var(--text); overflow-wrap: anywhere; }
    .sc-doi-row { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 0.35rem; }
    .sc-doi-text { font-size: 0.78rem; user-select: all; }
    .sc-copy-btn { min-height: 22px; padding: 0.05rem 0.4rem; font-size: 0.72rem; }
    .sc-chips { gap: 0.3rem; margin-top: 0.25rem; }
    .sc-chip-col, .sc-chip-type, .sc-read-mode { font-size: 0.72rem; padding: 0.08rem 0.45rem; }
    .sc-summary-box { padding: 0.65rem 0.75rem; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface-2); }
    .prose-sm { font-family: var(--font-read); font-size: 0.9rem; line-height: 1.52; color: var(--text); }
    .sc-body, .sc-abstract { margin: 0; overflow-wrap: break-word; }
    .sc-main-result { padding-top: 0.35rem; border-top: 1px solid var(--border); gap: 0.15rem; }
    .sc-sub-label { font-size: 0.74rem; font-weight: 650; color: var(--muted); }
    .sc-rq-list { margin: 0; padding-left: 1.1rem; gap: 0.25rem; }
    .sc-profile-list { margin: 0; gap: 0.35rem; }
    .sc-profile-row { display: grid; grid-template-columns: 94px minmax(0, 1fr); gap: 0.4rem; font-size: 0.83rem; line-height: 1.42; }
    .sc-profile-dt { font-weight: 600; color: var(--muted); font-size: 0.76rem; }
    .sc-profile-dd { margin: 0; color: var(--text); overflow-wrap: break-word; }
    .sc-status-tag {
      display: inline-flex; align-items: center; margin-left: 0.35rem; padding: 0.02rem 0.34rem;
      border-radius: 999px; border: 1px solid var(--border); background: var(--surface-2); color: var(--muted);
      font-family: var(--font-ui); font-size: 0.68rem; font-weight: 600; line-height: 1.3; vertical-align: middle; white-space: nowrap;
    }
    .sc-status-tag[data-state='objection'] { background: var(--warn-bg); color: var(--warn-fg); border-color: transparent; }
    .sc-status-tag[data-state='expired'] { background: var(--stale-bg); color: var(--stale-fg); border-color: transparent; }
  `],
})
export class SourceCardComponent {
  private readonly toast = inject(ToastService, { optional: true });

  readonly source = input.required<Record<string, unknown>>();
  readonly abstractSegments = input<AbstractSegment[] | null>(null);
  readonly abstractText = input<string>('');
  readonly showClose = input<boolean>(true);
  readonly openLabel = input<string>('Open in Reader →');

  readonly closeCard = output<void>();
  readonly openReader = output<string>();

  readonly view = computed(() => extractSourceCardView(this.source()));

  readonly hasBibMeta = computed(() => {
    const v = this.view();
    return Boolean(v.authors.length || v.venue || v.doi || v.studyName || v.collections.length || v.types.length);
  });

  readonly hasHighlightedSegments = computed(() => {
    const segs = this.abstractSegments();
    return Array.isArray(segs) && segs.length > 0;
  });

  readonly hasAbstract = computed(() => this.hasHighlightedSegments() || Boolean(this.abstractText().trim()));

  showStatusTag(owner: string, checkState: string): boolean {
    return owner !== 'human' || checkState !== 'checked';
  }

  statusTagText(owner: string, checkState: string): string {
    const glyph = checkStateGlyph(checkState);
    return owner === 'human' ? glyph : `${glyph} AI`;
  }

  statusTitle(owner: string, checkState: string): string {
    return `${owner === 'human' ? 'Yours' : 'AI'} · ${checkState || 'unchecked'}`;
  }

  copyDoi(doi: string): void {
    const clean = doi.trim();
    if (!clean) return;
    if (this.toast) {
      void this.toast.copy(clean, 'DOI copied');
    } else if (typeof navigator !== 'undefined' && navigator.clipboard) {
      void navigator.clipboard.writeText(clean).catch(() => {});
    }
  }
}

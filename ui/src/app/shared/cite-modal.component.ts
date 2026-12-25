import { Component, HostListener, computed, effect, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { ApiService } from '../core/api.service';
import { CiteModalService, CiteModalState } from '../core/cite-modal.service';
import { FocusTrapDirective } from '../core/focus-trap';
import { formatPageRef, hasReferencePageLabels } from '../core/page-labels';
import { parseAuthors } from '../core/ui-utils';
import { type VizPanel, toPanels } from '../core/viz-model';
import { CheckBadgeComponent } from './check-badge.component';
import { OwnerBadgeComponent } from './owner-badge.component';
import { RecordFigureComponent } from './record-figure.component';
import { SafeMarkdownComponent } from './safe-markdown.component';
import { VizViewComponent } from './viz-view.component';

type ResolvedKind = 'source' | 'item' | 'quote' | 'note' | 'collection' | 'review' | 'viz' | 'figure';

@Component({
  selector: 'lk-cite-modal',
  standalone: true,
  imports: [FormsModule, FocusTrapDirective, OwnerBadgeComponent, CheckBadgeComponent, RecordFigureComponent, SafeMarkdownComponent, VizViewComponent],
  template: `
    @if (cite.state(); as st) {
      <div class="backdrop cite-backdrop" (click)="close()">
        <section
          class="modal"
          role="dialog"
          aria-modal="true"
          aria-labelledby="cite-modal-title"
          lkFocusTrap
          (click)="$event.stopPropagation()"
        >
          <header class="modal-head">
            <div class="row head-left">
              @if (cite.history().length > 0) {
                <button type="button" class="ghost sm" (click)="cite.back()" title="Back to previous item">← Back</button>
              }
              <div class="head-meta">
                @switch (activeKind()) {
                  @case ('source') {
                    <h2 id="cite-modal-title">{{ sourceTitle() || sourceSlug() || 'Source' }}</h2>
                    <span class="mono muted">{{ sourceSlug() }}@if (sourceYear()) { · {{ sourceYear() }}}</span>
                  }
                  @case ('quote') {
                    <h2 id="cite-modal-title">{{ quoteSourceTitle() || 'Verbatim Quote' }}</h2>
                    <span class="mono muted">{{ quoteId() }}@if (quoteSourceSlug()) { · {{ quoteSourceSlug() }}}</span>
                  }
                  @case ('note') {
                    <h2 id="cite-modal-title">{{ noteTitle() || 'Research Note' }}</h2>
                    <span class="mono muted">
                      Note@if (noteSlug()) { · {{ noteSlug() }}}@if (noteIncludedInEvidence()) { · Included in evidence}
                    </span>
                  }
                  @case ('collection') {
                    <h2 id="cite-modal-title">{{ collectionName() || 'Collection' }}</h2>
                    <span class="mono muted">Collection · {{ collectionSources().length }} sources</span>
                  }
                  @case ('review') {
                    <h2 id="cite-modal-title">{{ reviewTitle() || 'Literature Review' }}</h2>
                    <span class="mono muted">Review · {{ reviewSlug() }}</span>
                  }
                  @case ('viz') {
                    <h2 id="cite-modal-title">{{ vizTitle() || 'Visualization' }}</h2>
                    <span class="mono muted">Visualization · {{ vizSlug() }}</span>
                  }
                  @case ('figure') {
                    <h2 id="cite-modal-title">{{ figure().startsWith('map:') ? 'Evidence map' : 'Comparison' }}</h2>
                    <span class="mono muted">{{ figure() }}</span>
                  }
                  @default {
                    <h2 id="cite-modal-title">{{ itemHeading() }}</h2>
                    <span class="mono muted">{{ itemId() }}</span>
                  }
                }
              </div>
            </div>

            <div class="row">
              @if (activeKind() === 'source' || (activeKind() === 'quote' && quote())) {
                <button type="button" class="primary sm" (click)="openInReader()">Open in Reader →</button>
              } @else if (activeKind() === 'item') {
                <button type="button" class="primary sm" (click)="openInKnowledge()">Open in Knowledge →</button>
              } @else if (activeKind() === 'note' && note()) {
                <button type="button" class="primary sm" (click)="openInNotes()">Open Note →</button>
              } @else if (activeKind() === 'collection' && collection()) {
                <button type="button" class="primary sm" (click)="openInCollection()">Open Collection →</button>
              } @else if (activeKind() === 'review' && review()) {
                <button type="button" class="primary sm" (click)="openInReviews()">Open Review →</button>
              } @else if (activeKind() === 'viz' && viz()) {
                <button type="button" class="primary sm" (click)="openVizInSynth()">Open in Synth →</button>
              }
              <button type="button" class="ghost sm" (click)="close()" aria-label="Close modal">✕</button>
            </div>
          </header>

          <div class="modal-body">
            @if (loading()) {
              <p class="muted">Loading…</p>
            } @else if (error()) {
              <div class="alert">{{ error() }}</div>
            } @else if (activeKind() === 'source' && source(); as src) {
              @if (sourceSummary()) {
                <div class="meta-card">
                  @if (sourceAuthors()) {
                    <div class="muted meta-authors">{{ sourceAuthors() }}@if (src['venue']) { · {{ src['venue'] }}}</div>
                  }
                  <p class="prose meta-summary">{{ sourceSummary() }}</p>
                </div>
              }
              @if (sourcePages() > 0) {
                <div class="pdf-controls row between">
                  <div class="row">
                    <button type="button" class="sm" [disabled]="page() <= 1" (click)="stepPage(-1)">Prev</button>
                    <span class="mono muted">{{ sourcePageCounter() }}</span>
                    <button type="button" class="sm" [disabled]="page() >= sourcePages()" (click)="stepPage(1)">Next</button>
                  </div>
                  <form class="row grow" (ngSubmit)="applyQuote()">
                    <input type="text" [(ngModel)]="quoteQuery" name="mq" placeholder="Highlight quote on page…" class="grow" />
                    <button type="submit" class="sm">Highlight</button>
                  </form>
                </div>
                <div class="page-frame">
                  <img class="page-img" [src]="pageImageUrl()" alt="PDF source page" />
                </div>
              } @else {
                <pre class="text-snippet mono">{{ textExcerpt() || 'No extracted text available.' }}</pre>
              }
            } @else if (activeKind() === 'quote' && quote(); as q) {
              <div class="row item-badges">
                @if (q['label']) {
                  <span class="chip">{{ q['label'] }}</span>
                }
                @if (q['owner']) {
                  <lk-owner-badge
                    [owner]="String(q['owner'] || 'agent')"
                    [originActor]="q['origin_actor'] ? String(q['origin_actor']) : null"
                    [originModel]="q['origin_model'] ? String(q['origin_model']) : null"
                    [approvedAt]="q['approved_at'] ? String(q['approved_at']) : null"
                    [showAudit]="true"
                  />
                }
                @if (q['page']) {
                  <span class="chip mono">{{ q['page_ref'] || 'p. ' + q['page'] }}</span>
                } @else if (q['locator']) {
                  <span class="chip mono">{{ q['locator'] }}</span>
                }
              </div>

              <div class="quote-card">
                <p class="prose">“{{ q['text'] }}”</p>
                <div class="row between quote-meta">
                  <span class="mono muted">
                    {{ q['source_title'] || q['source_slug'] || q['source_id'] }}
                    @if (q['source_slug'] && q['source_title']) { · {{ q['source_slug'] }}}
                    @if (q['locator'] && q['page']) { · {{ q['locator'] }}}
                  </span>
                </div>
              </div>

              @if (q['note']) {
                <p class="muted quote-note">{{ q['note'] }}</p>
              }

              <div class="row">
                @if (q['source_id']) {
                  <button
                    type="button"
                    class="primary sm"
                    (click)="inspectQuoteSource(String(q['source_id']), q['page'] ? Number(q['page']) : 1, String(q['text'] || ''))"
                  >
                    {{ q['page'] ? 'View on PDF ' + (q['page_ref'] || 'p. ' + q['page']) + ' →' : 'View in source →' }}
                  </button>
                  <button type="button" class="sm" (click)="openInReader()">Open in Reader →</button>
                }
              </div>
            } @else if (activeKind() === 'note' && note(); as n) {
              <div class="note-preview-body prose">
                @if (String(n['body_md'] || '').trim()) {
                  <lk-safe-markdown [markdown]="String(n['body_md'] || '')" [drawings]="true" />
                } @else {
                  <p class="muted">This note is currently empty.</p>
                }
              </div>
            } @else if (activeKind() === 'collection' && collection(); as col) {
              @if (col['description']) {
                <p class="prose">{{ col['description'] }}</p>
              }
              @if (collectionSources().length > 0) {
                <h3>Sources in Collection</h3>
                <div class="entity-list">
                  @for (s of collectionSources(); track s['id']) {
                    <button type="button" class="entity-row" (click)="cite.openSource(String(s['slug']))">
                      <span class="entity-title">{{ s['title'] || s['slug'] }}</span>
                      <span class="mono muted">{{ s['slug'] }}@if (s['year']) { · {{ s['year'] }}}</span>
                    </button>
                  }
                </div>
              } @else {
                <p class="muted">No sources in this collection yet.</p>
              }
            } @else if (activeKind() === 'review' && review(); as rev) {
              <div class="row item-badges">
                <span class="chip">Included: {{ reviewInclusion('include') }}</span>
                <span class="chip">Maybe: {{ reviewInclusion('maybe') }}</span>
                <span class="chip">Excluded: {{ reviewInclusion('exclude') }}</span>
              </div>
              @if (reviewQuestions().length > 0) {
                <h3>Research Questions</h3>
                <div class="entity-list">
                  @for (q of reviewQuestions(); track $index) {
                    <div class="meta-card">{{ q }}</div>
                  }
                </div>
              }
            } @else if (activeKind() === 'viz' && viz(); as v) {
              <lk-viz-view [panels]="vizPanels()" (openRecord)="cite.openTarget($event)" />
            } @else if (activeKind() === 'figure') {
              <lk-record-figure [target]="figure()" />
            } @else if (item(); as it) {
              <div class="row item-badges">
                <span class="chip">{{ formatItemKind(String(it['kind'] || '')) }}</span>
                <lk-owner-badge
                  [owner]="String(it['owner'] || 'agent')"
                  [originActor]="it['origin_actor'] ? String(it['origin_actor']) : null"
                  [originModel]="it['origin_model'] ? String(it['origin_model']) : null"
                  [approvedAt]="it['approved_at'] ? String(it['approved_at']) : null"
                  [showAudit]="true"
                />
                <lk-check-badge
                  [state]="String(it['effective_check_state'] || it['check_state'] || 'unchecked')"
                  [retracted]="Boolean(it['retracted'])"
                />
                @if (it['stance']) {
                  <span class="chip">{{ it['stance'] }}</span>
                }
              </div>

              <p class="prose item-stmt" [class.retracted]="Boolean(it['retracted'])">{{ it['statement'] }}</p>

              @if (itemDetails(it).length > 0) {
                <div class="meta-grid">
                  @for (d of itemDetails(it); track d.label) {
                    <div class="meta-kv">
                      <span class="muted">{{ d.label }}</span>
                      <span>{{ d.value }}</span>
                    </div>
                  }
                </div>
              }

              @if (answeringItems(it).length > 0) {
                <h3>Answering Findings & Claims</h3>
                <div class="entity-list">
                  @for (ans of answeringItems(it); track ans['id']) {
                    <button type="button" class="entity-row" (click)="cite.openItem(String(ans['id']))">
                      <span class="entity-title">{{ ans['statement'] }}</span>
                      <span class="mono muted">{{ ans['id'] }} · {{ ans['kind'] }}</span>
                    </button>
                  }
                </div>
              }

              @if (paperCoverage(it).length > 0) {
                <h3>Source Coverage</h3>
                <div class="entity-list">
                  @for (cov of paperCoverage(it); track cov['source_id']) {
                    <button type="button" class="entity-row" (click)="cite.openSource(String(cov['source_slug'] || cov['source_id']))">
                      <span class="entity-title">{{ cov['source_title'] || cov['source_slug'] }}</span>
                      <span class="chip">{{ cov['coverage'] }}</span>
                    </button>
                  }
                </div>
              }

              @if (itemRelations(it).length > 0) {
                <h3>Relations</h3>
                <div class="row">
                  @for (rel of itemRelations(it); track $index) {
                    <button
                      type="button"
                      class="chip rel-btn mono"
                      (click)="cite.openItem(String(rel['src_item_id'] === it['id'] ? rel['dst_item_id'] : rel['src_item_id']))"
                    >
                      {{ rel['rel'] }} → {{ rel['src_item_id'] === it['id'] ? rel['dst_item_id'] : rel['src_item_id'] }}
                    </button>
                  }
                </div>
              }

              @if (itemQuotes(it).length > 0) {
                <h3>Backing Verbatim Quotes</h3>
                <div class="quote-list">
                  @for (q of itemQuotes(it); track q['id']) {
                    <div class="quote-card">
                      <p class="prose">“{{ q['text'] }}”</p>
                      <div class="row between quote-meta">
                        <span class="mono muted">{{ q['id'] }} · {{ q['source_id'] }}@if (q['page']) { · {{ q['page_ref'] || 'p. ' + q['page'] }}}</span>
                        <button
                          type="button"
                          class="ghost sm"
                          (click)="inspectQuoteSource(String(q['source_id']), q['page'] ? Number(q['page']) : 1, String(q['text'] || ''))"
                        >
                          View page →
                        </button>
                      </div>
                    </div>
                  }
                </div>
              } @else if (it['kind'] !== 'question') {
                <p class="muted">No verbatim backing quotes attached.</p>
              }
            }
          </div>
        </section>
      </div>
    }
  `,
  styles: [`
    .backdrop {
      position: fixed;
      inset: 0;
      background: rgba(16, 16, 20, 0.52);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 1.25rem;
      z-index: 94;
    }
    .modal {
      width: min(860px, 100%);
      max-height: 88vh;
      display: flex;
      flex-direction: column;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      box-shadow: var(--shadow-md);
      overflow: hidden;
    }
    .modal-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
      padding: 0.85rem 1.15rem;
      border-bottom: 1px solid var(--border);
      background: var(--surface-2);
    }
    .head-left { min-width: 0; flex: 1 1 auto; flex-wrap: nowrap; }
    .head-meta { min-width: 0; }
    .head-meta h2 { margin: 0; font-size: 1rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .modal-body {
      padding: 1rem 1.15rem;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 0.85rem;
    }
    .meta-card {
      padding: 0.65rem 0.85rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface-2);
    }
    .meta-authors { font-size: 0.8rem; margin-bottom: 0.25rem; }
    .meta-summary { margin: 0; font-size: 0.92rem; }
    .meta-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
      gap: 0.5rem;
      padding: 0.65rem 0.85rem;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
    }
    .meta-kv { display: flex; flex-direction: column; gap: 0.1rem; font-size: 0.84rem; }
    .pdf-controls { gap: 0.5rem; }
    .page-frame {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      padding: 0.5rem;
      display: flex;
      justify-content: center;
    }
    .page-img { max-width: 100%; height: auto; border-radius: 3px; background: #ffffff; }
    .text-snippet {
      white-space: pre-wrap;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      padding: 0.85rem;
      max-height: 55vh;
      overflow: auto;
      margin: 0;
    }
    .note-preview-body {
      padding: 0.25rem 0.15rem;
    }
    .entity-list { display: flex; flex-direction: column; gap: 0.4rem; }
    .entity-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
      width: 100%;
      padding: 0.5rem 0.75rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface-2);
      text-align: left;
      white-space: normal;
      min-height: 0;
    }
    .entity-row:hover { border-color: var(--accent); background: var(--hover); }
    .entity-title { font-size: 0.88rem; font-weight: 520; color: var(--text); }
    .rel-btn { cursor: pointer; }
    .rel-btn:hover { border-color: var(--accent); color: var(--accent); }
    .item-badges { gap: 0.45rem; }
    .item-stmt { font-size: 1.04rem; margin: 0; }
    .quote-list { display: flex; flex-direction: column; gap: 0.65rem; }
    .quote-card {
      padding: 0.7rem 0.9rem;
      border: 1px solid var(--border);
      border-left: 3px solid var(--accent);
      border-radius: var(--radius-sm);
      background: var(--surface-2);
    }
    .quote-card p { margin: 0 0 0.45rem; }
    .quote-meta { font-size: var(--text-xs, 0.79rem); }
    .quote-note { margin: 0; font-size: 0.88rem; }
  `],
})
export class CiteModalComponent {
  readonly cite = inject(CiteModalService);
  private readonly api = inject(ApiService);
  private readonly router = inject(Router);
  readonly String = String;
  readonly Number = Number;
  readonly Boolean = Boolean;

  readonly loading = signal(false);
  readonly error = signal('');
  readonly activeKind = signal<ResolvedKind>('item');
  readonly source = signal<Record<string, unknown> | null>(null);
  readonly item = signal<Record<string, unknown> | null>(null);
  readonly quote = signal<Record<string, unknown> | null>(null);
  readonly note = signal<Record<string, unknown> | null>(null);
  readonly collection = signal<Record<string, unknown> | null>(null);
  readonly review = signal<Record<string, unknown> | null>(null);
  readonly viz = signal<Record<string, unknown> | null>(null);
  readonly figure = signal('');
  readonly page = signal(1);
  readonly activeQuote = signal('');
  readonly textExcerpt = signal('');

  quoteQuery = '';
  private loadSeq = 0;

  readonly vizPanels = computed<VizPanel[]>(() => {
    const layout = this.viz()?.['layout'] as Record<string, unknown> | undefined;
    return layout ? toPanels(layout) : [];
  });

  constructor() {
    effect(() => {
      const st = this.cite.state();
      if (!st) return;
      void this.load(st);
    });
  }

  @HostListener('document:keydown.escape', ['$event'])
  onEsc(ev: Event): void {
    if (!this.cite.state()) return;
    if (document.querySelector('.mmd-fullscreen')) return;
    ev.stopImmediatePropagation();
    this.close();
  }

  close(): void {
    this.cite.close();
  }

  private resetPayloads(): void {
    this.error.set('');
    this.source.set(null);
    this.item.set(null);
    this.quote.set(null);
    this.note.set(null);
    this.collection.set(null);
    this.review.set(null);
    this.viz.set(null);
    this.textExcerpt.set('');
  }

  private clampPage(p: number, totalPages: number): number {
    const safe = Number.isFinite(p) ? Math.floor(p) : 1;
    const minClamped = Math.max(1, safe);
    return totalPages > 0 ? Math.min(minClamped, totalPages) : minClamped;
  }

  private async loadSourceTextIfNeeded(
    src: Record<string, unknown>,
    seq: number,
    blockId?: string,
    pageOverride?: number,
    quoteOverride?: string,
  ): Promise<void> {
    const pages = Number(src['pages'] ?? 0);
    const needBlock = Boolean(blockId && blockId.trim());
    if (pages > 0 && !needBlock) return;
    const txt = await this.api.client.GET('/api/sources/{ref}/text', {
      params: { path: { ref: String(src['id']) } },
    });
    if (seq !== this.loadSeq) return;
    if (!txt.data) return;
    const data = txt.data as Record<string, unknown>;
    if (needBlock) {
      const targetId = blockId!.trim().toLowerCase();
      const figures = (src['figures'] as Record<string, unknown>[] | undefined) ?? [];
      const figMatch = figures.find((f) => {
        const fid = String(f['fig_id'] ?? '').trim().toLowerCase();
        const lbl = String(f['label'] ?? '').trim().toLowerCase();
        return fid === targetId || (lbl !== '' && lbl === targetId);
      });
      if (figMatch) {
        const figPage = Number(figMatch['page'] ?? 0);
        if (!pageOverride && figPage >= 1) {
          this.page.set(this.clampPage(figPage, pages));
        }
        const fText = String(figMatch['caption'] || figMatch['label'] || '').trim();
        if (fText) {
          if (pages > 0 && !quoteOverride) {
            const snippet = fText.slice(0, 120).trim();
            this.quoteQuery = snippet;
            this.activeQuote.set(snippet);
          } else if (pages === 0) {
            this.textExcerpt.set(fText.slice(0, 4000));
          }
        }
        return;
      }
      const blocks = (data['blocks'] as Record<string, unknown>[] | undefined) ?? [];
      const match = blocks.find((b) => String(b['block_id'] ?? '').trim().toLowerCase() === targetId);
      if (match) {
        const blockPage = Number(match['page'] ?? 0);
        if (!pageOverride && blockPage >= 1) {
          this.page.set(this.clampPage(blockPage, pages));
        }
        const bText = String(match['text'] ?? '').trim();
        if (bText) {
          if (pages > 0 && !quoteOverride) {
            const snippet = bText.slice(0, 120).trim();
            this.quoteQuery = snippet;
            this.activeQuote.set(snippet);
          } else if (pages === 0) {
            this.textExcerpt.set(bText.slice(0, 4000));
          }
        }
      }
    }
    if (pages === 0 && !this.textExcerpt()) {
      this.textExcerpt.set(String(data['raw_md'] ?? '').slice(0, 4000));
    }
  }

  private async resolveTargetViaApi(
    target: string,
    seq: number,
  ): Promise<void> {
    const res = await this.api.client.GET('/api/references/resolve', {
      params: { query: { target } },
    });
    if (seq !== this.loadSeq) return;
    if (res.error || !res.data) {
      this.error.set(String((res.error as Record<string, unknown> | undefined)?.['error'] ?? `Reference not found: ${target}`));
      return;
    }
    const payload = res.data as Record<string, unknown>;
    const kind = String(payload['kind'] ?? 'item') as ResolvedKind;
    const data = (payload['data'] as Record<string, unknown>) ?? {};
    this.activeKind.set(kind);
    if (kind === 'source') {
      const resolvedPage = payload['page'] ? Number(payload['page']) : undefined;
      const resolvedBlock = payload['block_id'] ? String(payload['block_id']) : undefined;
      const totalPages = Number(data['pages'] ?? 0);
      this.page.set(this.clampPage(resolvedPage ?? 1, totalPages));
      this.quoteQuery = '';
      this.activeQuote.set('');
      this.source.set(data);
      await this.loadSourceTextIfNeeded(data, seq, resolvedBlock, resolvedPage);
    } else if (kind === 'note') {
      this.note.set(data);
    } else if (kind === 'quote') {
      this.quote.set(data);
    } else if (kind === 'collection') {
      this.collection.set(data);
    } else if (kind === 'review') {
      this.review.set(data);
    } else if (kind === 'viz') {
      this.viz.set(data);
    } else {
      this.item.set(data);
    }
  }

  private async load(st: CiteModalState): Promise<void> {
    const seq = ++this.loadSeq;
    this.loading.set(true);
    this.resetPayloads();
    try {
      if (st.kind === 'source') {
        this.activeKind.set('source');
        this.page.set(Math.max(1, st.page ?? 1));
        this.quoteQuery = st.quote ?? '';
        this.activeQuote.set(st.quote ?? '');
        const res = await this.api.client.GET('/api/sources/{ref}', {
          params: { path: { ref: st.sourceRef } },
        });
        if (seq !== this.loadSeq) return;
        if (res.error || !res.data) {
          this.error.set(String((res.error as Record<string, unknown> | undefined)?.['error'] ?? `Source not found: ${st.sourceRef}`));
          return;
        }
        const src = res.data as Record<string, unknown>;
        this.page.set(this.clampPage(this.page(), Number(src['pages'] ?? 0)));
        this.source.set(src);
        await this.loadSourceTextIfNeeded(src, seq, st.blockId, st.page, st.quote);
      } else if (st.kind === 'quote') {
        this.activeKind.set('quote');
        const res = await this.api.client.GET('/api/quotes/{quote_id}', {
          params: { path: { quote_id: st.quoteId } },
        });
        if (seq !== this.loadSeq) return;
        if (res.error || !res.data) {
          this.error.set(String((res.error as Record<string, unknown> | undefined)?.['error'] ?? `Quote not found: ${st.quoteId}`));
          return;
        }
        this.quote.set(res.data as Record<string, unknown>);
      } else if (st.kind === 'note') {
        this.activeKind.set('note');
        const res = await this.api.client.GET('/api/notes/{ref}', {
          params: { path: { ref: st.noteRef } },
        });
        if (seq !== this.loadSeq) return;
        if (res.error || !res.data) {
          this.error.set(String((res.error as Record<string, unknown> | undefined)?.['error'] ?? `Note not found: ${st.noteRef}`));
          return;
        }
        this.note.set(res.data as Record<string, unknown>);
      } else if (st.kind === 'collection') {
        this.activeKind.set('collection');
        await this.resolveTargetViaApi(`col:${st.collectionRef}`, seq);
      } else if (st.kind === 'review') {
        this.activeKind.set('review');
        await this.resolveTargetViaApi(`rev:${st.reviewRef}`, seq);
      } else if (st.kind === 'viz') {
        this.activeKind.set('viz');
        await this.resolveTargetViaApi(`viz:${st.vizRef}`, seq);
      } else if (st.kind === 'figure') {
        this.figure.set(st.target.toLowerCase());
        this.activeKind.set('figure');
      } else if (st.kind === 'resolve') {
        await this.resolveTargetViaApi(st.target, seq);
      } else {
        this.activeKind.set('item');
        await this.resolveTargetViaApi(st.itemId, seq);
      }
    } catch {
      if (seq === this.loadSeq) {
        this.error.set('Failed to load reference. Please try again.');
      }
    } finally {
      if (seq === this.loadSeq) this.loading.set(false);
    }
  }

  sourceTitle(): string { return String(this.source()?.['title'] ?? ''); }
  sourceSlug(): string { return String(this.source()?.['slug'] ?? ''); }
  sourceYear(): string { return this.source()?.['year'] ? String(this.source()!['year']) : ''; }
  sourceAuthors(): string {
    return parseAuthors(this.source()?.['authors'], { arrayOnly: true }).join(', ');
  }
  sourceSummary(): string {
    const card = this.source()?.['card'] as Record<string, unknown> | undefined;
    return String(card?.['summary'] ?? card?.['main_result'] ?? '');
  }
  sourcePages(): number { return Number(this.source()?.['pages'] ?? 0); }
  sourcePageCounter(): string {
    const src = this.source();
    const pg = this.page();
    const total = this.sourcePages();
    if (hasReferencePageLabels(src)) {
      return `${formatPageRef(src, pg)} (${pg} / ${total})`;
    }
    return `Page ${pg} / ${total}`;
  }

  quoteId(): string { return String(this.quote()?.['id'] ?? ''); }
  quoteSourceTitle(): string { return String(this.quote()?.['source_title'] ?? ''); }
  quoteSourceSlug(): string { return String(this.quote()?.['source_slug'] ?? ''); }

  noteTitle(): string { return String(this.note()?.['title'] ?? this.note()?.['slug'] ?? ''); }
  noteSlug(): string { return String(this.note()?.['slug'] ?? ''); }
  noteIncludedInEvidence(): boolean { return Boolean(this.note()?.['include_in_evidence']); }
  collectionName(): string { return String(this.collection()?.['name'] ?? ''); }
  collectionSources(): Record<string, unknown>[] {
    return (this.collection()?.['sources'] as Record<string, unknown>[] | undefined) ?? [];
  }
  reviewTitle(): string { return String(this.review()?.['title'] ?? ''); }
  reviewSlug(): string { return String(this.review()?.['slug'] ?? ''); }
  reviewQuestions(): string[] {
    const qs = this.review()?.['questions'];
    return Array.isArray(qs) ? qs.map(String) : [];
  }
  reviewInclusion(key: string): number {
    const cnts = this.review()?.['inclusion_counts'] as Record<string, number> | undefined;
    return cnts?.[key] ?? 0;
  }

  vizTitle(): string {
    const meta = this.viz()?.['meta'] as Record<string, unknown> | undefined;
    return String(meta?.['title'] ?? this.viz()?.['title'] ?? '');
  }
  vizSlug(): string {
    const meta = this.viz()?.['meta'] as Record<string, unknown> | undefined;
    return String(meta?.['slug'] ?? this.viz()?.['slug'] ?? '');
  }

  itemId(): string { return String(this.item()?.['id'] ?? ''); }
  itemHeading(): string {
    const k = String(this.item()?.['kind'] ?? '');
    return this.formatItemKind(k) || 'Knowledge Item';
  }

  formatItemKind(kind: string): string {
    const map: Record<string, string> = {
      finding: 'Finding',
      cited: 'Cited Claim',
      synthesized: 'Synthesized Finding',
      model: 'Explanation or process',
      question: 'Research Question',
    };
    return map[kind] ?? kind;
  }

  itemDetails(it: Record<string, unknown>): Array<{ label: string; value: string }> {
    const fields: Array<[string, string]> = [
      ['Expected answer', String(it['expected_answer'] ?? '')],
      ['Design', String(it['design'] ?? '')],
      ['Sample', String(it['sample_n'] ?? '')],
      ['Scope', String(it['scope_text'] ?? '')],
      ['Type', String(it['model_type'] ?? '')],
      ['Method', String(it['method'] ?? '')],
      ...((it['critiques'] as Record<string, unknown>[] | undefined) ?? []).map((c): [string, string] => ['Critique', String(c['note'])]),
      ['Predicts', String(it['predicts'] ?? '')],
    ];
    return fields.filter(([, v]) => v.trim().length > 0).map(([label, value]) => ({ label, value }));
  }

  answeringItems(it: Record<string, unknown>): Record<string, unknown>[] {
    return (it['answering_items'] as Record<string, unknown>[] | undefined) ?? [];
  }

  paperCoverage(it: Record<string, unknown>): Record<string, unknown>[] {
    return (it['paper_coverage'] as Record<string, unknown>[] | undefined) ?? [];
  }

  itemRelations(it: Record<string, unknown>): Record<string, unknown>[] {
    return (it['relations'] as Record<string, unknown>[] | undefined) ?? [];
  }

  itemQuotes(it: Record<string, unknown>): Record<string, unknown>[] {
    return (it['quotes'] as Record<string, unknown>[] | undefined) ?? [];
  }

  pageImageUrl(): string {
    const ref = String(this.source()?.['id'] ?? '');
    const q = this.activeQuote().trim();
    const qs = q ? `?q=${encodeURIComponent(q)}` : '';
    return `/api/sources/${encodeURIComponent(ref)}/page/${this.page()}.png${qs}`;
  }

  stepPage(delta: number): void {
    const max = Math.max(1, this.sourcePages());
    this.page.update((p) => Math.max(1, Math.min(max, p + delta)));
  }

  applyQuote(): void {
    this.activeQuote.set(this.quoteQuery);
  }

  inspectQuoteSource(sourceId: string, page: number, quote: string): void {
    this.cite.openSource(sourceId, { page, quote });
  }

  openInReader(): void {
    if (this.activeKind() === 'quote') {
      const q = this.quote();
      const slug = String(q?.['source_slug'] || q?.['source_id'] || '');
      const pg = q?.['page'] ? Number(q['page']) : undefined;
      this.close();
      void this.router.navigate(slug ? ['/sources', slug] : ['/sources'], {
        queryParams: pg && pg >= 1 ? { page: pg } : undefined,
      });
      return;
    }
    const slug = this.sourceSlug();
    const pg = this.page();
    this.close();
    void this.router.navigate(slug ? ['/sources', slug] : ['/sources'], {
      queryParams: pg > 1 ? { page: pg } : undefined,
    });
  }

  openInKnowledge(): void {
    const kind = String(this.item()?.['kind'] ?? '');
    const tab = kind === 'question' ? 'rqs' : 'claims';
    const item = String(this.item()?.['id'] ?? '');
    this.close();
    void this.router.navigate(['/knowledge', tab], { queryParams: item ? { item } : undefined });
  }

  openInNotes(): void {
    const slug = String(this.note()?.['slug'] ?? '');
    this.close();
    void this.router.navigate(slug ? ['/notes', slug] : ['/notes']);
  }

  openInCollection(): void {
    const id = String(this.collection()?.['id'] ?? '');
    this.close();
    void this.router.navigate(id ? ['/collections', id] : ['/collections']);
  }

  openInReviews(): void {
    const slug = this.reviewSlug();
    this.close();
    void this.router.navigate(slug ? ['/reviews', slug] : ['/reviews']);
  }

  openVizInSynth(): void {
    const slug = String((this.viz()?.['meta'] as Record<string, unknown> | undefined)?.['slug'] ?? '');
    this.close();
    void this.router.navigate(['/synth'], slug ? { queryParams: { viz: slug } } : {});
  }
}

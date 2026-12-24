import { Component, HostListener, computed, effect, inject, signal, untracked } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { ApiService } from '../../core/api.service';
import { CiteModalService } from '../../core/cite-modal.service';
import { ToastService } from '../../core/toast.service';
import { extractError, kindLabel } from '../../core/ui-utils';
import { CheckBadgeComponent } from '../../shared/check-badge.component';
import { OwnerBadgeComponent } from '../../shared/owner-badge.component';
import { type SourceJumpTarget, SourceViewerComponent } from '../../shared/source-viewer.component';

type Rec = Record<string, unknown>;
type Outcome = 'approved' | 'rejected' | 'edited' | 'skipped';

const ITEM_ID_RE = /\b(?:fn|fa|sf|mo|rq)-[0-9a-f]{6,}\b/i;

/** Walks through claims one at a time: the passage on its page beside the claim, its aim, and any objection. */
@Component({
  selector: 'lk-check',
  standalone: true,
  imports: [FormsModule, RouterLink, SourceViewerComponent, OwnerBadgeComponent, CheckBadgeComponent],
  template: `
    <div class="check-page">
      <header class="row between check-head">
        <div class="row">
          <button type="button" class="ghost sm" (click)="leave()">← Back</button>
          <strong>Check claims</strong>
          @if (!finished()) { <span class="muted">{{ index() + 1 }} of {{ ids().length }}</span> }
        </div>
        <span class="muted hint">A approve · R reject · E edit · S skip · P previous</span>
      </header>

      @if (finished()) {
        <div class="done">
          <h2>{{ ids().length === 0 ? 'Nothing to check' : 'Done' }}</h2>
          <p>{{ summary() }}</p>
          <button type="button" class="primary" (click)="leave()">Back</button>
        </div>
      } @else {
        <div class="check-body">
          <div class="check-left">
            @if (source(); as src) {
              <lk-source-viewer [source]="src" mode="paper" [jumpTarget]="jump()" />
            } @else if (item()) {
              <div class="empty">This claim quotes no passage. Judge it by the claims it rests on.</div>
            }
          </div>

          <aside class="check-right" aria-label="Claim to check">
            @if (loadError(); as err) {
              <div class="load-err" role="alert">
                <p>{{ err }}</p>
                <div class="row">
                  <button type="button" class="primary sm" (click)="retryLoad()">Try again</button>
                  <button type="button" class="ghost sm" (click)="next('skipped')">Skip</button>
                </div>
              </div>
            } @else if (item(); as it) {
              <div class="row">
                <span class="chip">{{ kindLabel(it) }}</span>
                <lk-owner-badge
                  [owner]="String(it['owner'] || 'agent')"
                  [originActor]="it['origin_actor'] ? String(it['origin_actor']) : null"
                  [originModel]="it['origin_model'] ? String(it['origin_model']) : null"
                />
                <lk-check-badge [state]="String(it['effective_check_state'])" [retracted]="Boolean(it['retracted'])" />
              </div>

              @if (claimSource(); as src) {
                <div class="source-meta">
                  <a class="source-link" [routerLink]="['/sources', String(src['slug'] || src['id'])]">{{ String(src['title'] || src['slug']) }}</a>
                  @if (sourceByline(src)) { <span class="muted"> · {{ sourceByline(src) }}</span> }
                </div>
              }

              @if (mode() === 'edit') {
                <form class="stack" (ngSubmit)="saveEdit()">
                  <textarea [(ngModel)]="draft" name="draft" rows="4" aria-label="Claim"></textarea>
                  <div class="row">
                    <button type="submit" class="primary" [disabled]="busy() || !draft.trim()">Save and approve</button>
                    <button type="button" class="ghost" (click)="mode.set('')">Cancel</button>
                  </div>
                </form>
              } @else {
                <p class="statement">{{ it['statement'] }}</p>
              }

              @if (it['check_note']) {
                <p class="check-note muted">Check note: {{ it['check_note'] }}</p>
              }

              @if (it['kind'] === 'finding' && !fromTranscript()) {
                @for (aim of list(it, 'paper_questions'); track String(aim['id'])) {
                  <p class="aim">Answers the paper’s aim: {{ aim['question'] }}
                    @if (aim['quote_text']) { <span class="muted">“{{ aim['quote_text'] }}”@if (aim['quote_page']) { · p. {{ aim['quote_page'] }} }</span> }
                  </p>
                } @empty {
                  <p class="aim muted">No stated aim linked: this may be a side result.</p>
                }
              }

              @for (o of openObjections(); track String(o['id'])) {
                <div class="objection">
                  @if (objectionRefItem(o); as refIt) {
                    @if (o['who'] === 'contests') {
                      <span>⚠ Contested by: </span>
                      <button type="button" class="inline-claim-btn" (click)="inspectClaim(refIt)">“{{ refIt['statement'] }}”</button>
                    } @else {
                      <span>⚠ {{ o['who'] }}: {{ o['why'] }} — </span>
                      <button type="button" class="inline-claim-btn" (click)="inspectClaim(refIt)">“{{ refIt['statement'] }}”</button>
                    }
                  } @else {
                    <span>⚠ {{ o['who'] }}: {{ o['why'] }}</span>
                  }
                </div>
              }
              @for (c of list(it, 'critiques'); track String(c['id'])) {
                <p class="critique">Critique ({{ c['owner'] === 'human' ? 'yours' : 'AI' }}): {{ c['note'] }}</p>
              }
              @if (it['effective_check_state'] === 'expired') {
                <p class="objection">↻ This changed after it was checked.</p>
              }

              @for (q of list(it, 'quotes'); track String(q['id'])) {
                <button
                  type="button"
                  class="passage"
                  [class.active]="q['id'] === quoteId()"
                  [class.rejected-passage]="q['check_state'] === 'rejected'"
                  (click)="show(q)"
                >
                  @if (q['label'] || q['check_state'] === 'rejected') {
                    <span class="passage-head">
                      @if (q['label']) { <span class="passage-label">{{ q['label'] }}</span> }
                      @if (q['check_state'] === 'rejected') {
                        <span class="passage-rejected-badge">⚠ Previously rejected passage — Approve will promote it</span>
                      }
                    </span>
                  }
                  <span class="passage-text">“{{ q['text'] }}”@if (q['page']) { <span class="mono muted"> · p. {{ q['page'] }}</span> }</span>
                  @if (q['note']) {
                    <span class="passage-note">Note: {{ q['note'] }}</span>
                  }
                  @if (q['check_state'] === 'rejected' && q['check_note']) {
                    <span class="passage-reject-reason">Rejection reason: {{ q['check_note'] }}</span>
                  }
                </button>
              }

              @if (supportingBasis().length > 0) {
                <div class="stack">
                  <strong>Rests on</strong>
                  @for (b of supportingBasis(); track String(b['id'])) {
                    <div class="basis">
                      <lk-check-badge [state]="String(b['effective_check_state'])" [retracted]="Boolean(b['retracted'])" />
                      <button type="button" class="basis-btn" (click)="inspectClaim(b)">
                        <span>{{ b['statement'] }}</span>
                        @for (c of list(b, 'critiques'); track String(c['id'])) { <em class="muted"> Critique: {{ c['note'] }}</em> }
                      </button>
                    </div>
                  }
                </div>
              }

              @if (contestedByItems().length > 0) {
                <div class="stack contested-section">
                  <strong>Contested by</strong>
                  @for (b of contestedByItems(); track String(b['id'])) {
                    <div class="basis contested">
                      <lk-check-badge [state]="String(b['effective_check_state'])" [retracted]="Boolean(b['retracted'])" />
                      <button type="button" class="basis-btn" (click)="inspectClaim(b)">
                        <span>{{ b['statement'] }}</span>
                        @for (c of list(b, 'critiques'); track String(c['id'])) { <em class="muted"> Critique: {{ c['note'] }}</em> }
                      </button>
                    </div>
                  }
                </div>
              }

              @if (mode() === 'reject') {
                <form class="stack" (ngSubmit)="reject()">
                  <input type="text" [(ngModel)]="reason" name="reason" placeholder="Why is it wrong? The next extraction sees this." aria-label="Reason for rejecting" />
                  <div class="row">
                    <button type="submit" class="danger" [disabled]="busy() || !reason.trim()">Reject</button>
                    <button type="button" class="ghost" (click)="mode.set('')">Cancel</button>
                  </div>
                </form>
              } @else if (mode() === '') {
                <div class="row actions">
                  <button type="button" class="primary" [disabled]="busy()" (click)="approve()">
                    {{ openObjections().length > 0 ? '✓ Approve anyway' : '✓ Approve' }}
                  </button>
                  <button type="button" [disabled]="busy()" (click)="start('reject')">✗ Reject</button>
                  <button type="button" [disabled]="busy()" (click)="start('edit')">Edit</button>
                  <button type="button" class="ghost" [disabled]="busy()" (click)="next('skipped')">Skip</button>
                  @if (index() > 0) { <button type="button" class="ghost" [disabled]="busy()" (click)="goToIndex(index() - 1)">Previous</button> }
                </div>
              }
            } @else {
              <p class="muted">Loading…</p>
            }
          </aside>
        </div>
      }
    </div>
  `,
  styles: [`
    .check-page { display: flex; flex-direction: column; height: 100%; min-height: 0; }
    .check-head { flex: 0 0 auto; padding: 0.6rem 1rem; border-bottom: 1px solid var(--border); background: var(--surface); }
    .hint { font-size: 0.8rem; }
    .check-body { flex: 1 1 auto; min-height: 0; display: flex; }
    .check-left { flex: 1 1 60%; min-width: 0; display: flex; flex-direction: column; overflow: hidden; }
    .check-left lk-source-viewer { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; }
    .check-right { flex: 0 0 40%; min-width: 0; padding: 1rem; display: flex; flex-direction: column; gap: 0.7rem; overflow-y: auto; border-left: 1px solid var(--border); background: var(--surface); }
    .stack { display: flex; flex-direction: column; gap: 0.45rem; }
    .source-meta { font-size: 0.84rem; line-height: 1.35; }
    .source-link { font-weight: 560; color: var(--accent); text-decoration: none; }
    .source-link:hover { text-decoration: underline; }
    .statement { margin: 0; font-size: 1.05rem; font-weight: 550; line-height: 1.5; }
    .check-note { margin: 0; font-size: 0.84rem; }
    .aim { margin: 0; font-size: 0.86rem; }
    .objection { margin: 0; padding: 0.45rem 0.65rem; border-radius: var(--radius-sm); background: var(--warn-bg); color: var(--warn-fg); font-size: 0.88rem; }
    .inline-claim-btn {
      display: inline;
      min-height: 0;
      padding: 0;
      border: 0;
      background: transparent;
      color: inherit;
      font: inherit;
      font-weight: 550;
      text-decoration: underline;
      text-align: left;
      cursor: pointer;
    }
    .critique { margin: 0; padding-left: 0.65rem; border-left: 2px solid var(--warn-fg); font-size: 0.88rem; }
    .passage { display: flex; flex-direction: column; gap: 0.28rem; width: 100%; padding: 0.5rem 0.65rem; border: 0; border-left: 2px solid var(--border-strong); border-radius: 0 4px 4px 0; background: var(--surface-2); font-family: var(--font-read); font-size: 0.88rem; font-weight: 400; text-align: left; white-space: normal; }
    .passage.active { border-left-color: var(--accent); }
    .passage.rejected-passage { border-left-color: var(--danger); background: var(--danger-bg); }
    .passage-head { display: flex; flex-wrap: wrap; align-items: center; gap: 0.35rem; font-family: var(--font-ui); }
    .passage-label {
      display: inline-block;
      padding: 0.06rem 0.42rem;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--muted);
      font-size: 0.72rem;
      font-weight: 600;
      text-transform: lowercase;
    }
    .passage-rejected-badge {
      display: inline-block;
      padding: 0.08rem 0.45rem;
      border-radius: 4px;
      background: var(--danger);
      color: #ffffff;
      font-size: 0.72rem;
      font-weight: 600;
    }
    .passage-text { display: block; }
    .passage-note { display: block; font-family: var(--font-ui); font-size: 0.8rem; color: var(--text); font-weight: 500; }
    .passage-reject-reason { display: block; font-family: var(--font-ui); font-size: 0.78rem; color: var(--danger-fg); }
    .basis { display: flex; gap: 0.45rem; align-items: baseline; font-size: 0.86rem; }
    .basis.contested { padding: 0.35rem 0.5rem; border-left: 2px solid var(--warn-fg); border-radius: 0 4px 4px 0; background: var(--warn-bg); color: var(--warn-fg); }
    .basis-btn {
      flex: 1 1 auto;
      min-height: 0;
      padding: 0;
      border: 0;
      background: transparent;
      color: inherit;
      font: inherit;
      text-align: left;
      white-space: normal;
      cursor: pointer;
    }
    .basis-btn:hover { text-decoration: underline; }
    .load-err { padding: 0.75rem; border: 1px solid var(--danger); border-radius: var(--radius-sm); background: var(--danger-bg); color: var(--danger-fg); }
    .actions { flex-wrap: wrap; padding-top: 0.3rem; }
    .done { margin: 4rem auto; text-align: center; }
    @media (max-width: 860px) {
      .check-body { flex-direction: column; }
      .check-right { flex: 1 1 50%; border-left: 0; border-top: 1px solid var(--border); }
    }
  `],
})
export class CheckComponent {
  private readonly api = inject(ApiService);
  private readonly citeModal = inject(CiteModalService);
  private readonly toast = inject(ToastService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly params = toSignal(this.route.queryParamMap);
  readonly String = String;
  readonly kindLabel = kindLabel;
  readonly Boolean = Boolean;

  readonly ids = computed(() => [...new Set((this.params()?.get('items') ?? '').split(',').filter(Boolean))], {
    equal: (a, b) => a.join() === b.join(),
  });
  readonly index = signal(0);
  readonly finished = computed(() => this.index() >= this.ids().length);
  readonly item = signal<Rec | null>(null);
  readonly loadError = signal('');
  readonly supportingBasis = signal<Rec[]>([]);
  readonly contestingBasis = signal<Rec[]>([]);
  readonly refItems = signal<Record<string, Rec>>({});
  readonly source = signal<Rec | null>(null);
  readonly claimSource = signal<Rec | null>(null);
  readonly fromTranscript = computed(() => this.claimSource()?.['kind'] === 'transcript' || this.source()?.['kind'] === 'transcript');
  readonly quoteId = signal('');
  readonly jump = signal<SourceJumpTarget | null>(null);
  readonly mode = signal<'' | 'edit' | 'reject'>('');
  readonly busy = signal(false);
  readonly openObjections = computed(() => this.list(this.item() ?? {}, 'objections').filter((o) => !o['settled']));
  readonly contestedByItems = computed<Rec[]>(() => {
    const byId = new Map<string, Rec>();
    for (const b of this.contestingBasis()) {
      const id = String(b['id'] ?? '');
      if (id) byId.set(id, b);
    }
    for (const o of this.openObjections()) {
      if (o['who'] === 'contests') {
        const ref = this.objectionRefItem(o);
        if (ref) {
          const id = String(ref['id'] ?? '');
          if (id && !byId.has(id)) byId.set(id, ref);
        }
      }
    }
    return Array.from(byId.values());
  });
  readonly outcomes = signal<Record<string, Outcome>>({});
  readonly summary = computed(() => {
    const all = Object.values(this.outcomes());
    return (['approved', 'edited', 'rejected', 'skipped'] as Outcome[])
      .map((o) => ({ o, n: all.filter((x) => x === o).length }))
      .filter((x) => x.n > 0)
      .map((x) => `${x.n} ${x.o}`)
      .join(' · ');
  });
  draft = '';
  reason = '';
  private seq = 0;

  constructor() {
    effect(() => {
      const list = this.ids();
      untracked(() => {
        const rawAt = Number(this.params()?.get('at') ?? '0');
        const initialIdx = Number.isInteger(rawAt) && rawAt >= 0 && rawAt < list.length ? rawAt : 0;
        this.index.set(initialIdx);
        this.outcomes.set({});
      });
    });
    effect(() => {
      const id = this.ids()[this.index()];
      if (id) untracked(() => void this.load(id));
    });
  }

  list(rec: Rec, key: string): Rec[] { return (rec[key] as Rec[] | undefined) ?? []; }

  sourceByline(src: Rec | null): string {
    if (!src) return '';
    const rawAuthors = Array.isArray(src['authors'])
      ? (src['authors'] as unknown[]).map((a) => String(a ?? '').trim()).filter(Boolean)
      : [];
    const authorLabel =
      rawAuthors.length === 0
        ? ''
        : rawAuthors.length === 1
          ? rawAuthors[0]
          : rawAuthors.length === 2
            ? `${rawAuthors[0]} & ${rawAuthors[1]}`
            : `${rawAuthors[0]} et al.`;
    const year = src['year'] ? String(src['year']) : '';
    return [authorLabel, year].filter(Boolean).join(', ');
  }

  private objectionRefId(o: Rec): string {
    const direct = String(o['ref'] ?? '').trim();
    if (direct && ITEM_ID_RE.test(direct)) return direct;
    const match = String(o['why'] ?? '').match(ITEM_ID_RE);
    return match ? match[0] : '';
  }

  objectionRefItem(o: Rec): Rec | null {
    const id = this.objectionRefId(o);
    return id ? (this.refItems()[id] ?? null) : null;
  }

  inspectClaim(claim: Rec): void {
    const quotes = this.list(claim, 'quotes');
    if (quotes.length > 0) {
      void this.show(quotes[0]);
      return;
    }
    const id = String(claim['id'] ?? '');
    if (id) this.citeModal.openItem(id);
  }

  @HostListener('window:keydown', ['$event'])
  onKey(ev: KeyboardEvent): void {
    if (ev.isComposing || ev.keyCode === 229) return;
    if (typeof document !== 'undefined' && document.querySelector('[role="dialog"]')) return;
    if (ev.key === 'Escape' && this.mode()) {
      ev.preventDefault();
      this.mode.set('');
      return;
    }
    const el = ev.target as HTMLElement | null;
    if (ev.ctrlKey || ev.metaKey || ev.altKey || ev.repeat || this.busy() || this.mode() || this.finished() || !this.item()) return;
    if (el?.closest('input, textarea, select, [contenteditable], [role="dialog"]')) return;
    const key = ev.key.toLowerCase();
    const act = {
      a: () => void this.approve(),
      r: () => this.start('reject'),
      e: () => this.start('edit'),
      s: () => this.next('skipped'),
      p: () => { if (this.index() > 0) this.goToIndex(this.index() - 1); },
    }[key];
    if (!act) return;
    ev.preventDefault();
    act();
  }

  retryLoad(): void {
    const id = this.ids()[this.index()];
    if (id) void this.load(id);
  }

  private async load(id: string): Promise<void> {
    const seq = ++this.seq;
    this.item.set(null);
    this.loadError.set('');
    this.supportingBasis.set([]);
    this.contestingBasis.set([]);
    this.refItems.set({});
    this.claimSource.set(null);
    this.mode.set('');
    const res = await this.api.client.GET('/api/knowledge/items/{item_id}', { params: { path: { item_id: id } } });
    if (seq !== this.seq) return;
    if (res.error) {
      if (res.response.status === 404) this.next();
      else {
        const msg = extractError(res.error, 'Could not load the claim');
        this.loadError.set(msg);
        this.toast.show(msg, 'error');
      }
      return;
    }
    const it = res.data as Rec;
    const quote = this.list(it, 'quotes')[0];
    if (quote) {
      await this.show(quote, seq);
      if (seq !== this.seq) return;
      this.claimSource.set(this.source());
    } else {
      this.source.set(null);
      const itemSourceId = String(it['source_id'] ?? it['about_source_id'] ?? '').trim();
      if (itemSourceId) {
        const sRes = await this.api.client.GET('/api/sources/{ref}', { params: { path: { ref: itemSourceId } } });
        if (seq !== this.seq) return;
        this.claimSource.set((sRes.data as Rec | undefined) ?? null);
      }
    }

    const rels = this.list(it, 'relations');
    const supportIds = rels.filter((r) => r['rel'] === 'supports').map((r) => String(r['dst_item_id'] ?? '')).filter(Boolean);
    const contestIds = rels.filter((r) => r['rel'] === 'contests').map((r) => String(r['dst_item_id'] ?? '')).filter(Boolean);
    const objRefIds = this.list(it, 'objections')
      .filter((o) => !o['settled'])
      .map((o) => this.objectionRefId(o))
      .filter(Boolean);
    const allIds = [...new Set([...supportIds, ...contestIds, ...objRefIds])];
    const fetched = await Promise.all(
      allIds.map((rid) => this.api.client.GET('/api/knowledge/items/{item_id}', { params: { path: { item_id: rid } } })),
    );
    if (seq !== this.seq) return;
    const byId: Record<string, Rec> = {};
    for (let i = 0; i < allIds.length; i++) {
      const data = fetched[i]?.data as Rec | undefined;
      if (data) byId[allIds[i]] = data;
    }
    this.refItems.set(byId);
    this.supportingBasis.set(supportIds.map((rid) => byId[rid]).filter((x): x is Rec => Boolean(x)));
    this.contestingBasis.set(contestIds.map((rid) => byId[rid]).filter((x): x is Rec => Boolean(x)));
    this.item.set(it);
  }

  async show(q: Rec, seq = this.seq): Promise<void> {
    const sid = String(q['source_id']);
    if (this.source()?.['id'] !== sid) {
      const res = await this.api.client.GET('/api/sources/{ref}', { params: { path: { ref: sid } } });
      if (seq !== this.seq) return;
      this.source.set((res.data as Rec | undefined) ?? null);
    }
    this.quoteId.set(String(q['id']));
    let line = 0;
    try {
      line = Number((JSON.parse(String(q['lines_json'] || 'null')) as number[] | null)?.[0] ?? 0);
    } catch {
      line = 0;
    }
    this.jump.set({ line: line || null, page: Number(q['page'] ?? 0) || null, quote: String(q['text'] ?? ''), seq: Date.now() });
  }

  start(mode: 'edit' | 'reject'): void {
    this.draft = String(this.item()?.['statement'] ?? '');
    this.reason = '';
    this.mode.set(mode);
    setTimeout(() => document.querySelector<HTMLElement>('.check-right textarea, .check-right input')?.focus());
  }

  goToIndex(idx: number): void {
    this.index.set(idx);
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { at: idx > 0 ? idx : null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  next(outcome?: Outcome): void {
    const id = this.ids()[this.index()];
    if (outcome && id) this.outcomes.update((o) => ({ ...o, [id]: outcome }));
    this.goToIndex(this.index() + 1);
  }

  approve(): Promise<void> { return this.verdict({ verdict: 'accept', note: '', settle_objections: this.openObjections().length > 0 }, 'approved'); }

  async reject(): Promise<void> {
    if (this.reason.trim()) await this.verdict({ verdict: 'reject', note: this.reason.trim(), settle_objections: false }, 'rejected');
  }

  async saveEdit(): Promise<void> {
    const statement = this.draft.trim();
    if (!statement || this.busy()) return;
    this.busy.set(true);
    const res = await this.api.client.PATCH('/api/knowledge/items/{item_id}', { params: { path: { item_id: String(this.item()?.['id']) } }, body: { statement } });
    this.busy.set(false);
    if (res.error) { this.toast.show(extractError(res.error, 'Could not save the change'), 'error'); return; }
    const updatedSig = (res.data as Rec | undefined)?.['current_sig'] ? String((res.data as Rec)['current_sig']) : null;
    await this.verdict({ verdict: 'accept', note: '', settle_objections: this.openObjections().length > 0 }, 'edited', updatedSig);
  }

  private async verdict(
    body: { verdict: 'accept' | 'reject'; note: string; settle_objections: boolean },
    outcome: Outcome,
    overrideSig?: string | null,
  ): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    const cur = this.item();
    const id = String(cur?.['id'] ?? '');
    const expectedSig = overrideSig !== undefined
      ? overrideSig
      : (cur?.['current_sig'] ? String(cur['current_sig']) : null);
    const res = await this.api.client.POST('/api/knowledge/items/{item_id}/check', {
      params: { path: { item_id: id } },
      body: { ...body, expected_sig: expectedSig },
    });
    this.busy.set(false);
    if (res.error) {
      if (res.response.status === 409) {
        this.toast.show('This claim changed while you were reading it — reloaded.', 'error');
        void this.load(id);
      } else {
        this.toast.show(extractError(res.error, 'Could not save the check'), 'error');
      }
      return;
    }
    this.next(outcome);
  }

  leave(): void {
    const back = this.params()?.get('back') ?? '';
    void this.router.navigateByUrl(back.startsWith('/') && !back.startsWith('/check') ? back : '/desk');
  }
}

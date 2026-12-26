import { Component, ElementRef, HostListener, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { extractError, slugify } from '../../core/ui-utils';
import { ExportMenuComponent } from '../../shared/export-menu.component';
import { BatchConfirmModalComponent } from './batch-confirm-modal.component';
import { ReviewCellInspectorComponent } from './review-cell-inspector.component';
import { ReviewConfigFormComponent } from './review-config-form.component';
import { ReviewGridComponent } from './review-grid.component';
import { ReviewScreeningComponent } from './review-screening.component';
import { ReviewSynthesizeComponent } from './review-synthesize.component';
import {
  COLUMN_PRESETS,
  ColumnPresetMeta,
  PRESET_COLUMNS,
  PicotsPreset,
  extractReviewScopeCollections,
  formatRqColumnLabel,
  getColumnPresetMeta,
  parseReviewQuestions,
  statusIconMeta,
} from './review-helpers';
import { REVIEWS_SHARED_STYLES } from './reviews-shared.styles';
import { ReviewsStore } from './reviews.store';

@Component({
  selector: 'lk-reviews',
  standalone: true,
  providers: [ReviewsStore],
  imports: [
    FormsModule,
    ExportMenuComponent,
    BatchConfirmModalComponent,
    ReviewConfigFormComponent,
    ReviewScreeningComponent,
    ReviewGridComponent,
    ReviewCellInspectorComponent,
    ReviewSynthesizeComponent,
  ],
  template: `
    <div
      class="page-wrap"
      [class.wide-wrap]="Boolean(store.activeSlug()) && (store.step() === 'grid' || (store.step() === 'scope' && Boolean(store.selectedSourceCard())))"
    >
      @if (store.error()) {
        <div class="alert row between">
          <span>{{ store.error() }}</span>
          <button type="button" class="ghost sm" (click)="store.error.set('')">Dismiss</button>
        </div>
      }

      @if (store.refreshError()) {
        <div class="alert warn row between" role="alert">
          <span>Refresh failed: {{ store.refreshError() }}</span>
          <div class="row nowrap">
            <button type="button" class="sm" (click)="store.retryLoadDetail()">Retry</button>
            <button type="button" class="ghost sm" (click)="store.refreshError.set('')">Dismiss</button>
          </div>
        </div>
      }

      @if (!store.activeSlug()) {
        <!-- List View -->
        <header class="page-head row between">
          <div>
            <h1>Literature Reviews</h1>
            <p class="muted mb-0">{{ store.reviewList().length }} {{ store.reviewList().length === 1 ? 'review' : 'reviews' }}</p>
          </div>
          <button type="button" class="primary" (click)="toggleCreate()">
            {{ createOpen() ? 'Close' : '+ New Review' }}
          </button>
        </header>

        @if (createOpen()) {
          <section class="card create-card">
            <div class="row between mb-sm">
              <h2>New Literature Review</h2>
              <button type="button" class="ghost sm" (click)="createOpen.set(false)">Cancel</button>
            </div>

            <form class="stack" (ngSubmit)="createReview()">
              <div class="form-grid">
                <label class="field grow">
                  <span class="label">Title</span>
                  <input type="text" [(ngModel)]="newTitle" name="ntitle" placeholder="e.g. Sleep duration and executive function" required />
                </label>
                <label class="field slug-field">
                  <span class="label">Slug (optional)</span>
                  <input type="text" [(ngModel)]="newSlug" name="nslug" [placeholder]="slugify(newTitle) || 'sleep-review'" />
                </label>
              </div>

              <label class="field">
                <span class="label">Research Questions (one question per line)</span>
                <textarea
                  [(ngModel)]="newRqsText"
                  name="nrqs"
                  rows="3"
                  placeholder="How does sleep restriction affect working memory?&#10;Effects of sleep, diet, and exercise on mood in shift workers"
                ></textarea>
              </label>

              <div class="field">
                <label class="label" for="new-review-preset">Columns preset</label>
                <select id="new-review-preset" [(ngModel)]="newPreset" name="npreset" aria-describedby="new-review-preset-explain">
                  @for (p of columnPresets; track p.key) {
                    <option [value]="p.key">{{ p.optionLabel }}</option>
                  }
                </select>
                @let presetMeta = activePresetMeta();
                <div id="new-review-preset-explain" class="preset-explain">
                  <div class="preset-summary">{{ presetMeta.summary }}</div>
                  <div class="preset-cols-preview">
                    <span class="muted">Starting columns:</span>
                    @for (col of presetMeta.columns; track col.key) {
                      <span class="chip preset-col-chip">{{ col.label }}</span>
                    }
                    <span class="chip preset-col-chip preset-col-finding">{{ previewFindingColsLabel() }}</span>
                  </div>
                  <div class="muted sub-meta">
                    Presets set the initial Extraction Grid columns (profile fields + one finding column per RQ, or Key Finding if blank). You can add, rename, or remove columns anytime in Config.
                  </div>
                </div>
              </div>

              @if (store.collections().length > 0) {
                <div class="field">
                  <span class="label">Collection scope (optional — leave unselected for all sources)</span>
                  <div class="row scope-pills" role="group" aria-label="Restrict new review to collections">
                    <button
                      type="button"
                      class="pill"
                      [class.active]="newScopeCollections().length === 0"
                      [attr.aria-pressed]="newScopeCollections().length === 0"
                      (click)="newScopeCollections.set([])"
                    >
                      All sources
                    </button>
                    @for (col of store.collections(); track col['id'] || col['name']) {
                      @let cname = String(col['name'] ?? '');
                      <button
                        type="button"
                        class="pill"
                        [class.active]="newScopeCollections().includes(cname)"
                        [attr.aria-pressed]="newScopeCollections().includes(cname)"
                        [title]="String(col['path'] || cname)"
                        (click)="toggleNewScopeCollection(cname)"
                      >
                        {{ col['path'] || cname }}
                      </button>
                    }
                  </div>
                </div>
              }

              <div class="critique-field">
                <label class="row check-opt">
                  <input type="checkbox" [(ngModel)]="newAppraisal" name="napp" />
                  <span>Include critical appraisal (critique)</span>
                </label>
                <p class="muted sub-meta critique-explain">
                  When running <strong>Fill cells</strong>, the AI also critiques each included paper for overclaiming, confounders, methodological flaws, or gaps (distinct from author-stated limitations) and shows critiques beside findings in the Extraction Grid. Uses extra Primary LLM calls; toggle anytime in Config.
                </p>
              </div>

              <div class="row end">
                <button type="submit" class="primary" [disabled]="store.saving() || !newTitle.trim()">
                  {{ store.saving() ? 'Creating…' : 'Create Review' }}
                </button>
              </div>
            </form>
          </section>
        }

        @if (store.reviewList().length === 0) {
          <div class="empty">
            No literature reviews yet. Create one to screen sources, extract a structured grid, and synthesize findings.
          </div>
        } @else {
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Title</th>
                  <th title="Whether Fill cells also runs critical appraisal (critique) on included papers">Critique</th>
                  <th>Scope &amp; Columns</th>
                  <th class="col-actions">Export</th>
                </tr>
              </thead>
              <tbody>
                @for (r of store.reviewList(); track r['id']) {
                  <tr>
                    <td>
                      <button type="button" class="link-btn" (click)="store.openReview(String(r['slug']))">
                        {{ r['title'] }}
                      </button>
                      <div class="muted mono sub-meta">{{ r['slug'] }}</div>
                    </td>
                    <td>
                      @if (r['appraisal']) {
                        <span class="chip" title="Fill cells also runs critical appraisal and shows critiques beside findings">Critique</span>
                      } @else {
                        <span class="muted" title="Standard extraction without critical appraisal">Standard</span>
                      }
                    </td>
                    <td class="muted">
                      {{ listCount(r, 'questions') }} RQs · {{ listCount(r, 'columns') }} columns
                      @let rScopeCols = scopeColsOf(r);
                      @if (rScopeCols.length > 0) { · {{ rScopeCols.join(', ') }} }
                    </td>
                    <td class="col-actions">
                      <lk-export-menu kind="review" [entityId]="String(r['id'])" [includeCsv]="true" [compact]="true" />
                    </td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
        }
      } @else if (store.grid()) {
        <!-- Literature Review Detail: 3-Step Stepper -->
        <header class="detail-head">
          <div class="row between">
            <div class="row">
              <button type="button" class="ghost sm" (click)="store.backToList()">← Reviews</button>
              <span class="muted mono">{{ store.activeReviewSlug() }}</span>
            </div>
            <div class="row">
              <button type="button" class="sm" [class.active-toggle]="store.configOpen()" (click)="store.configOpen.update(v => !v)">
                {{ store.configOpen() ? 'Close Config' : 'Config' }}
              </button>
              <lk-export-menu kind="review" [entityId]="store.activeReviewId()" [includeCsv]="true" [compact]="true" />
              @if (!store.confirmDeleteReview()) {
                <button type="button" class="ghost sm danger-text" (click)="store.confirmDeleteReview.set(true)">
                  Delete review
                </button>
              }
            </div>
          </div>
          <h1 class="detail-title">{{ store.activeReviewTitle() }}</h1>

          @if (store.confirmDeleteReview()) {
            <div class="delete-confirm-bar row between mt-xs" role="alert">
              <span>
                Delete review <strong>“{{ store.activeReviewTitle() }}”</strong>? This permanently removes
                <strong>{{ store.inclusionsCount() }}</strong> screening decision(s) (extracted findings are kept).
                This cannot be undone.
              </span>
              <div class="row nowrap">
                <button type="button" class="danger sm" [disabled]="store.mutating()" (click)="store.deleteReview()">
                  {{ store.mutating() ? 'Deleting…' : 'Confirm delete' }}
                </button>
                <button type="button" class="ghost sm" [disabled]="store.mutating()" (click)="store.confirmDeleteReview.set(false)">
                  Cancel
                </button>
              </div>
            </div>
          }
        </header>

        @if (store.configOpen()) {
          <lk-review-config-form />
        }

        <!-- 3-Step Stepper -->
        <nav class="stepper" aria-label="Review workflow steps">
          <button type="button" class="step-btn" [class.active]="store.step() === 'scope'" (click)="store.setStep('scope')">
            <span class="step-num">1</span>
            <span>Scope &amp; Screening</span>
            <span class="step-meta">{{ store.sortedGridRows().length }} included</span>
          </button>
          <span class="step-sep" aria-hidden="true">·</span>
          <button type="button" class="step-btn" [class.active]="store.step() === 'grid'" (click)="store.setStep('grid')">
            <span class="step-num">2</span>
            <span>Extraction Grid</span>
            <span class="step-meta">{{ store.sortedGridRows().length }} × {{ store.gridColumnsList().length }}</span>
          </button>
          <span class="step-sep" aria-hidden="true">·</span>
          <button type="button" class="step-btn" [class.active]="store.step() === 'synthesize'" (click)="store.setStep('synthesize')">
            <span class="step-num">3</span>
            <span>Synthesize &amp; Export</span>
            <span class="step-meta">{{ store.linkedSyntheses().length }} findings</span>
          </button>
        </nav>

        @if (store.step() === 'scope') {
          <lk-review-screening />
        }

        @if (store.step() === 'grid') {
          <lk-review-grid>
            @if (store.selectedCell()) {
              <lk-review-cell-inspector inspector />
            }
          </lk-review-grid>
        }

        @if (store.step() === 'synthesize') {
          <lk-review-synthesize />
        }
      } @else {
        <div class="empty">
          @if (store.loading()) {
            Loading review…
          } @else {
            Review not found. <button type="button" class="link-btn" (click)="store.backToList()">Return to Reviews</button>
          }
        </div>
      }
      @if (store.pendingBatchConfirm(); as dlg) {
        <lk-batch-confirm-modal
          [dialog]="dlg"
          [launching]="store.launchingJob()"
          [screeningReview]="store.screeningReview()"
          (confirm)="store.confirmBatchAction()"
          (cancel)="store.cancelBatchConfirm()"
        />
      }
    </div>
  `,
  styles: [
    REVIEWS_SHARED_STYLES,
    `
      .wide-wrap { max-width: none; }
      .page-head { margin-bottom: 1.1rem; }
      .page-head h1 { margin: 0; }
      .detail-head { margin-bottom: 1rem; }
      .detail-title { margin: 0.4rem 0 0; }
      .create-card { margin-bottom: 1rem; }
      .slug-field { width: 210px; }
      .col-actions { width: 1%; white-space: nowrap; text-align: right; }
      .preset-explain { margin-top: 0.25rem; padding: 0.5rem 0.65rem; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface-2); display: flex; flex-direction: column; gap: 0.35rem; }
      .preset-summary { font-size: 0.82rem; color: var(--text); line-height: 1.4; }
      .preset-cols-preview { display: flex; flex-wrap: wrap; align-items: center; gap: 0.3rem; font-size: 0.78rem; }
      .preset-col-chip { font-size: 0.74rem; padding: 0.08rem 0.42rem; }
      .preset-col-finding { background: var(--accent-soft); color: var(--accent); border-color: var(--accent); }
      .delete-confirm-bar { padding: 0.6rem 0.8rem; border: 1px solid var(--danger-fg); border-radius: var(--radius-sm); background: var(--danger-bg); color: var(--danger-fg); font-size: 0.86rem; }
      .stepper { display: flex; align-items: center; gap: 0.45rem; flex-wrap: wrap; padding: 0.5rem 0.2rem; margin-bottom: 1rem; border-bottom: 1px solid var(--border); }
      .step-btn { display: inline-flex; align-items: center; gap: 0.45rem; padding: 0.35rem 0.75rem; border-radius: 999px; border: 1px solid transparent; background: transparent; color: var(--muted); font-weight: 550; }
      .step-btn:hover { background: var(--hover); color: var(--text); border-color: transparent; }
      .step-btn.active { background: var(--accent-soft); color: var(--accent); border-color: var(--accent); }
      .step-num { display: inline-flex; align-items: center; justify-content: center; width: 20px; height: 20px; border-radius: 999px; font-size: 0.74rem; font-weight: 700; background: var(--surface-2); color: var(--text); }
      .step-btn.active .step-num { background: var(--accent); color: var(--accent-ink); }
      .step-meta { font-size: 0.76rem; color: var(--muted); font-weight: 450; }
      .step-sep { color: var(--border-strong); }
    `,
  ],
})
export class ReviewsComponent {
  readonly store = inject(ReviewsStore);
  private readonly el: ElementRef<HTMLElement> = inject(ElementRef);
  readonly String = String;
  readonly Boolean = Boolean;
  readonly slugify = (text: string) => slugify(text, 48);
  readonly columnPresets = COLUMN_PRESETS;

  // Create form state
  readonly createOpen = signal(false);
  newTitle = '';
  newSlug = '';
  newRqsText = '';
  newPreset: PicotsPreset = 'picots';
  newAppraisal = false;
  readonly newScopeCollections = signal<string[]>([]);

  constructor() {
    this.store.registerDomHooks({
      focusReason: (sourceId) => {
        setTimeout(() => {
          this.el.nativeElement
            .querySelector<HTMLTextAreaElement>(`textarea[data-reason-src="${CSS.escape(sourceId)}"]`)
            ?.focus();
        }, 0);
      },
      scrollInspectorIfNotSticky: () => {
        setTimeout(() => {
          const drawer = this.el.nativeElement.querySelector<HTMLElement>('aside.inspector-drawer');
          if (!drawer) return;
          const pos = typeof window !== 'undefined' ? window.getComputedStyle(drawer).position : '';
          if (pos !== 'sticky') drawer.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        }, 0);
      },
    });
  }

  activePresetMeta(): ColumnPresetMeta {
    return getColumnPresetMeta(this.newPreset);
  }

  previewFindingColsLabel(): string {
    const count = parseReviewQuestions(this.newRqsText).length;
    const prefix = this.activePresetMeta().columns.length > 0 ? '+ ' : '';
    if (count === 0) return `${prefix}Key Finding`;
    return count === 1 ? `${prefix}1 RQ finding` : `${prefix}${count} RQ findings`;
  }

  listCount(r: Record<string, unknown>, key: string): number {
    return ((r[key] as unknown[] | undefined) ?? []).length;
  }

  scopeColsOf(r: Record<string, unknown>): string[] {
    return extractReviewScopeCollections(r);
  }

  toggleCreate(): void {
    this.createOpen.update((v) => !v);
    this.store.error.set('');
  }

  toggleNewScopeCollection(name: string): void {
    const clean = name.trim();
    if (!clean) return;
    this.newScopeCollections.update((list) => (list.includes(clean) ? list.filter((c) => c !== clean) : [...list, clean]));
  }

  async createReview(): Promise<void> {
    const title = this.newTitle.trim();
    const slug = this.slugify(this.newSlug.trim() || title) || 'review';
    if (!title || !slug) return;
    this.store.saving.set(true);
    this.store.error.set('');
    try {
      const questions = parseReviewQuestions(this.newRqsText);
      const baseCols = [...PRESET_COLUMNS[this.newPreset]];
      const rqLabelMap = this.store.rqLabelById();
      const rqCols = questions.map((q, idx) => ({
        key: `rq_${idx + 1}`,
        label: formatRqColumnLabel(q, idx, rqLabelMap),
        kind: 'finding',
      }));
      const columns: Record<string, unknown>[] = [
        ...baseCols.map((c) => ({ ...c })),
        ...(rqCols.length > 0 ? rqCols : [{ key: 'finding', label: 'Key Finding', kind: 'finding' }]),
      ];
      const scopeCols = this.newScopeCollections();
      const res = await this.store.api.client.POST('/api/reviews', {
        body: {
          slug,
          title,
          kind: 'review',
          questions,
          columns,
          appraisal: this.newAppraisal,
          manuscript_source_id: null,
          ...(scopeCols.length > 0 ? { scope: { collections: [...scopeCols] } } : {}),
        },
      });
      if (res.error || !res.data) {
        const msg = extractError(res.error, 'Create review failed');
        this.store.error.set(msg);
        this.store.toast.show(msg, 'error');
        return;
      }
      const createdSlug = String((res.data as Record<string, unknown>)['slug'] || slug);
      this.newTitle = '';
      this.newSlug = '';
      this.newRqsText = '';
      this.newPreset = 'picots';
      this.newAppraisal = false;
      this.newScopeCollections.set([]);
      this.createOpen.set(false);
      this.store.toast.show('Literature review created', 'success');
      await this.store.loadBase();
      this.store.openReview(createdSlug);
    } catch (e) {
      const msg = extractError(e, 'Create review failed');
      this.store.error.set(msg);
      this.store.toast.show(msg, 'error');
    } finally {
      this.store.saving.set(false);
    }
  }

  // --- Keyboard shortcuts in Step 1 (U6-17) & Escape in Step 2 (U6-27) ---
  @HostListener('document:keydown', ['$event'])
  onDocumentKeydown(ev: KeyboardEvent): void {
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (this.store.cite.state()) return;
    if (this.store.pendingBatchConfirm()) {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        this.store.cancelBatchConfirm();
      }
      return;
    }
    if (typeof document !== 'undefined' && document.querySelector('[role="dialog"][aria-modal="true"]')) return;

    const target = ev.target as HTMLElement | null;
    const tag = target?.tagName?.toLowerCase() ?? '';
    const isTyping = tag === 'input' || tag === 'textarea' || tag === 'select' || Boolean(target?.isContentEditable);

    if (ev.key === 'Escape' && this.store.step() === 'scope' && this.store.selectedSourceCard() && !isTyping) {
      ev.preventDefault();
      this.store.closeSourceCard();
      return;
    }

    if (ev.key === 'Escape' && this.store.step() === 'grid' && this.store.selectedCell()) {
      if (this.store.cancelActiveInspectorSubform()) {
        ev.preventDefault();
        return;
      }
      if (!isTyping) {
        ev.preventDefault();
        this.store.closeCellInspector();
        return;
      }
    }

    if (isTyping || !this.store.activeSlug() || this.store.step() !== 'scope' || this.store.configOpen()) return;
    if (!this.store.grid()) return;
    const candidates = this.store.filteredCandidates();
    if (candidates.length === 0) return;

    const key = ev.key.toLowerCase();
    if (key === 'j' || key === 'k') {
      ev.preventDefault();
      const curIdx = candidates.findIndex((c) => String(c['id']) === this.store.focusedSourceId());
      const nextIdx =
        key === 'j'
          ? curIdx < 0
            ? 0
            : Math.min(candidates.length - 1, curIdx + 1)
          : curIdx <= 0
            ? 0
            : curIdx - 1;
      const nextSrc = candidates[nextIdx];
      const nextId = String(nextSrc['id']);
      const nextSlug = String(nextSrc['slug'] ?? '');
      const st = this.store.candidateStatus(nextId, nextSlug);
      this.store.focusedSourceId.set(nextId);
      this.store.focusedRowAnnouncement.set(
        `Focused ${String(nextSrc['title'] || nextSlug)}, ${statusIconMeta(st).label} (${nextIdx + 1} of ${candidates.length})`,
      );
      setTimeout(() => {
        const rowEl = this.el.nativeElement.querySelector<HTMLElement>(
          `tr[data-screen-row="${CSS.escape(nextId)}"]`,
        );
        rowEl?.focus({ preventScroll: true });
        rowEl?.scrollIntoView({ block: 'nearest' });
      }, 0);
      return;
    }

    if (key === 'i' || key === 'e' || key === 'm') {
      ev.preventDefault();
      const cur = candidates.find((c) => String(c['id']) === this.store.focusedSourceId()) ?? candidates[0];
      if (!cur) return;
      const sid = String(cur['id']);
      const sslug = String(cur['slug']);
      this.store.focusedSourceId.set(sid);
      const st = this.store.candidateStatus(sid, sslug);
      const dec: 'include' | 'exclude' | 'maybe' = key === 'i' ? 'include' : key === 'e' ? 'exclude' : 'maybe';
      void this.store.decideSource(sid, sslug, dec, st.proposalId);
    }
  }
}

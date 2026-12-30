import { Component, inject, input } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { JobsListComponent } from '../../shared/jobs-list.component';
import { GradingStore } from './grading.store';

@Component({
  selector: 'lk-grading-overview-tab',
  standalone: true,
  imports: [FormsModule, JobsListComponent],
  template: `
    @let ms = manuscript();
    <div class="panel-scroll stack">
      <p class="muted tiny-note overview-check-hint">
        Use <strong>Check…</strong> above to run targeted <span class="mono">/verify</span> checks; agents record review notes as leads until you confirm (✓) them.
      </p>

      <section class="sub-card">
        <h3>Summary</h3>
        <div class="stat-grid">
          <div class="stat-box">
            <span class="stat-num">{{ store.confirmedFindingsCount() }}</span>
            <span class="muted">Confirmed</span>
          </div>
          <div class="stat-box">
            <span class="stat-num">{{ store.openFindingsCount() }}</span>
            <span class="muted">To review</span>
          </div>
          <div class="stat-box">
            <span class="stat-num">{{ store.citationSummary()['in_library_refs'] || 0 }}/{{ store.citationSummary()['unique_refs'] || 0 }}</span>
            <span class="muted">Refs in library</span>
          </div>
          <div class="stat-box">
            <span class="stat-num">{{ store.activeRubricGradedCount() }}/{{ store.activeRubricCriteria().length }}</span>
            <span class="muted">Rubric graded</span>
          </div>
        </div>
      </section>

      <section class="sub-card">
        <div class="row between mb-xs">
          <h3 class="mb-0">Checks &amp; Jobs</h3>
          @if (store.runningDossierJobsCount() > 0) {
            <span class="chip mono">{{ store.runningDossierJobsCount() }} running</span>
          }
        </div>
        <lk-jobs-list
          [jobs]="store.dossierJobs()"
          [liveMap]="store.jobLiveMap()"
          [compact]="true"
          emptyText="No checks run on this dossier yet."
          (changed)="store.onDossierJobsChanged()"
        />
      </section>

      <section class="sub-card">
        <div class="row between mb-xs">
          <h3 class="mb-0">Attached Materials ({{ store.attachments().length }})</h3>
          <button type="button" class="ghost sm" (click)="store.attachBarOpen.set(true)">+ Attach</button>
        </div>
        @if (store.attachments().length === 0) {
          <p class="muted mb-0">No interviews, CSV tables, or appendices attached yet.</p>
        } @else {
          <div class="stack-xs">
            @for (att of store.attachments(); track String(att['id'])) {
              <div class="att-row row between">
                <button type="button" class="link-btn" (click)="store.selectActiveDoc(String(att['id']))">
                  <span class="chip">{{ att['resource_kind'] || 'file' }}</span>
                  {{ att['title'] }}
                </button>
                <div class="row nowrap">
                  @if (store.confirmDeleteAttId() === String(att['id'])) {
                    <button
                      type="button"
                      class="danger sm"
                      [disabled]="store.deletingAttId() === String(att['id'])"
                      (click)="store.deleteAttachment(String(att['id']))"
                    >
                      {{ store.deletingAttId() === String(att['id']) ? 'Removing…' : 'Confirm remove' }}
                    </button>
                    <button type="button" class="ghost sm" [disabled]="store.deletingAttId() === String(att['id'])" (click)="store.confirmDeleteAttId.set('')">Cancel</button>
                  } @else {
                    <button type="button" class="ghost sm danger-text" (click)="store.confirmDeleteAttId.set(String(att['id']))">Remove</button>
                  }
                </div>
              </div>
            }
          </div>
        }
      </section>

      <section class="sub-card">
        <div class="row between mb-xs">
          <h3 class="mb-0">Dossier Settings</h3>
          <div class="row">
            @if (ms['has_body']) {
              <button
                type="button"
                class="ghost sm"
                [disabled]="store.autoNaming() || store.saving()"
                (click)="store.autoNameDossier()"
                title="Detect title, authors, year, venue, and DOI from page 1"
              >
                {{ store.autoNaming() ? 'Auto-naming…' : 'Auto-name from content' }}
              </button>
            }
            @if (store.metaDirty()) {
              <span class="chip warn-chip">Unsaved</span>
            }
          </div>
        </div>
        @if (store.metaError()) {
          <div class="alert warn mb-xs" role="alert">{{ store.metaError() }}</div>
        }
        <form class="stack-xs" (ngSubmit)="store.saveDossierMeta()">
          <label class="field">
            <span class="label">Title</span>
            <input
              type="text"
              [ngModel]="store.metaTitle"
              (ngModelChange)="store.metaTitle = $event; store.markMetaDirty()"
              name="mTitle"
              class="full-in"
              placeholder="Dossier title"
              required
            />
          </label>
          <label class="field">
            <span class="label">Authors (semicolon-separated)</span>
            <input
              type="text"
              [ngModel]="store.metaAuthors"
              (ngModelChange)="store.metaAuthors = $event; store.markMetaDirty()"
              name="mAuthors"
              class="full-in"
              placeholder="e.g. Jane Doe; John Smith"
            />
          </label>
          <div class="row">
            <label class="field year-field">
              <span class="label">Year</span>
              <input
                type="text"
                [ngModel]="store.metaYear"
                (ngModelChange)="store.metaYear = $event; store.markMetaDirty()"
                name="mYear"
                class="year-in mono"
                placeholder="2026"
                inputmode="numeric"
              />
            </label>
            <label class="field grow">
              <span class="label">Venue</span>
              <input
                type="text"
                [ngModel]="store.metaVenue"
                (ngModelChange)="store.metaVenue = $event; store.markMetaDirty()"
                name="mVenue"
                class="full-in"
                placeholder="Journal / Conference"
              />
            </label>
          </div>
          <label class="field">
            <span class="label">DOI</span>
            <input
              type="text"
              [ngModel]="store.metaDoi"
              (ngModelChange)="store.metaDoi = $event; store.markMetaDirty()"
              name="mDoi"
              class="full-in mono"
              placeholder="10.xxxx/..."
            />
          </label>
          <div class="row">
            <select [ngModel]="store.metaDocType" (ngModelChange)="store.metaDocType = $event; store.markMetaDirty()" name="mDocType" class="sm-select" aria-label="Document type">
              <option value="expose">Exposée</option>
              <option value="thesis">Thesis</option>
              <option value="manuscript">Manuscript</option>
              <option value="artifacts">Artifacts only</option>
              <option value="other">Other</option>
            </select>
            <input type="text" [ngModel]="store.metaDraftLabel" (ngModelChange)="store.metaDraftLabel = $event; store.markMetaDirty()" name="mDraft" class="small-in" placeholder="Draft (e.g. v1)" aria-label="Draft label" />
          </div>
          <div class="row">
            <label class="field grow">
              <span class="label">Follows previous draft</span>
              <select
                [ngModel]="store.metaFollowsId"
                (ngModelChange)="store.metaFollowsId = $event; store.markMetaDirty()"
                name="mFollows"
                class="sm-select full-in"
              >
                <option value="">None (first draft)</option>
                @for (d of store.otherDossiers(); track String(d['source_id'])) {
                  <option [value]="String(d['source_id'])">{{ d['title'] }} ({{ d['slug'] }})</option>
                }
              </select>
            </label>
          </div>
          @if (Number(ms['pages'] || 0) > 0) {
            <div class="page-anchor-box stack-xs">
              <div class="row between">
                <span class="label">Reference page numbering</span>
                <div class="row">
                  @if (store.isViewingMainManuscript()) {
                    <button
                      type="button"
                      class="ghost sm"
                      (click)="store.setMetaPageAnchor(store.viewerPage(), 1)"
                      [title]="'Map current PDF page ' + store.viewerPage() + ' to reference page 1'"
                    >
                      PDF p. {{ store.viewerPage() }} = p. 1
                    </button>
                  }
                  @if (store.metaPageOffsetActive) {
                    <button type="button" class="ghost sm" (click)="store.clearMetaPageAnchor()">
                      {{ store.hasPdfPageLabels(ms) ? 'Use PDF labels' : 'Reset to 1–N' }}
                    </button>
                  }
                </div>
              </div>
              <div class="muted tiny-meta">{{ store.describePageNumbering(ms) }}</div>
              <div class="row page-anchor-row">
                <label class="check-inline tiny-note">
                  <input type="checkbox" [ngModel]="store.metaPageOffsetActive" (ngModelChange)="store.metaPageOffsetActive = $event; store.markMetaDirty()" name="mPgOffOn" />
                  <span>Manual:</span>
                </label>
                <span class="muted tiny-meta">PDF p.</span>
                <input
                  type="number"
                  class="page-in mono"
                  min="1"
                  [max]="Number(ms['pages'] || 1)"
                  [disabled]="!store.metaPageOffsetActive"
                  [ngModel]="store.metaPdfAnchor"
                  (ngModelChange)="store.metaPdfAnchor = $event; store.markMetaDirty()"
                  name="mPdfAnchor"
                  aria-label="Technical PDF page"
                />
                <span class="muted tiny-meta">= Ref p.</span>
                <input
                  type="number"
                  class="page-in mono"
                  min="1"
                  [disabled]="!store.metaPageOffsetActive"
                  [ngModel]="store.metaRefAnchor"
                  (ngModelChange)="store.metaRefAnchor = $event; store.markMetaDirty()"
                  name="mRefAnchor"
                  aria-label="Reference page number"
                />
              </div>
            </div>
          }
          <div class="row end mt-xs">
            <button type="submit" class="primary sm" [disabled]="store.saving() || store.autoNaming() || !store.metaTitle.trim()">
              {{ store.saving() ? 'Saving…' : 'Save Settings' }}
            </button>
          </div>
        </form>
      </section>
    </div>
  `,
  styles: [`
    :host { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; }
    .panel-scroll { position: relative; flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 0.9rem 1rem 1.5rem; }
    .overview-check-hint { margin: 0; }
    .sub-card { padding: 0.8rem 0.9rem; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--bg); }
    .stat-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0.5rem; }
    .stat-box { padding: 0.55rem 0.7rem; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface); display: flex; flex-direction: column; }
    .stat-num { font-size: 1.1rem; font-weight: 650; font-family: var(--font-mono); }
    .att-row { padding: 0.3rem 0; border-top: 1px solid var(--border); }
    .att-row:first-child { border-top: 0; }
    .warn-chip { background: var(--warn-bg); color: var(--warn-fg); border-color: var(--warn-fg); }
    .sm-select { min-height: 28px; font-size: 0.8rem; padding: 0 0.45rem; }
    .small-in { width: 120px; min-height: 28px; font-size: 0.82rem; }
    .year-field { width: 84px; flex: 0 0 auto; }
    .year-in { width: 100%; min-height: 28px; font-size: 0.82rem; }
    .page-in { width: 62px; min-height: 28px; font-size: 0.82rem; }
    .full-in { width: 100%; min-height: 28px; font-size: 0.82rem; }
    .page-anchor-box { padding-top: 0.4rem; border-top: 1px solid var(--border); }
    .page-anchor-row { gap: 0.35rem; flex-wrap: wrap; align-items: center; }
    .tiny-note { font-size: 0.8rem; }
    .tiny-meta { font-size: 0.74rem; }
  `],
})
export class GradingOverviewTabComponent {
  readonly store = inject(GradingStore);
  readonly manuscript = input.required<Record<string, unknown>>();
  readonly String = String;
  readonly Number = Number;
}

import { Component, ElementRef, afterRenderEffect, inject, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { AgentPromptsCardComponent } from '../../shared/agent-prompts-card.component';
import { ExportMenuComponent } from '../../shared/export-menu.component';
import { FileDropDirective } from '../../shared/file-drop.directive';
import { READER_SHELL_STYLES } from '../../shared/reader-shell.styles';
import { GradingStore } from './grading.store';

@Component({
  selector: 'lk-dossiers-list',
  standalone: true,
  imports: [
    FormsModule,
    FileDropDirective,
    AgentPromptsCardComponent,
    ExportMenuComponent,
  ],
  template: `
    <div
      class="page-wrap"
      lkFileDrop
      #pageDrop="lkFileDrop"
      [disabled]="store.batchUploading()"
      (dragOverChange)="store.dossierDragOver.set($event)"
      (filesDropped)="store.uploadDossierFiles($event)"
    >
      <header class="page-head row between">
        <div>
          <h1>Grading Dossiers</h1>
          <p class="muted sub-line">
            {{ store.dossiers().length }} {{ store.dossiers().length === 1 ? 'dossier' : 'dossiers' }}
            @if (store.dossiers().length > 0) {
              · {{ store.gradedDossiersCount() }} of {{ store.dossiers().length }} graded
            }
            · check exposées, theses, manuscripts, or intermediate artifacts — isolated from your Research library
          </p>
        </div>
        <button type="button" class="primary" (click)="store.toggleCreateOpen()">
          {{ store.createOpen() ? 'Close' : '+ New Dossier' }}
        </button>
      </header>

      <section class="card upload-strip" [class.drag-over]="store.dossierDragOver()">
        <div class="row between upload-main">
          <div class="row grow upload-lead">
            <label class="btn sm file-pick-btn" [class.disabled]="store.batchUploading()">
              Choose files
              <input
                type="file"
                multiple
                accept=".pdf,.txt,.md"
                class="sr-only"
                [disabled]="store.batchUploading()"
                (change)="store.onDossierFileSelect($event)"
              />
            </label>
            @if (store.batchUploading()) {
              <span class="muted" aria-live="polite">{{ store.batchUploadStatus() || 'Creating dossiers & scanning citations…' }}</span>
            } @else {
              <span class="muted drop-hint">Drop .pdf, .txt, or .md manuscripts anywhere on this page</span>
            }
          </div>

          <div class="row upload-opts">
            <select
              class="sm-select"
              [disabled]="store.batchUploading()"
              [ngModel]="store.quickDocType"
              (ngModelChange)="store.onQuickDocTypeChange($event)"
              name="qDocType"
              aria-label="Default document type for dropped files"
            >
              <option value="expose">Exposée</option>
              <option value="thesis">Thesis</option>
              <option value="manuscript">Manuscript</option>
              <option value="other">Other</option>
            </select>
            <select
              #quickRubricSelect
              class="sm-select"
              [disabled]="store.batchUploading()"
              [ngModel]="store.quickRubricId()"
              (ngModelChange)="store.onQuickRubricChange($event)"
              name="qRubric"
              aria-label="Default rubric for dropped files"
            >
              <option value="">No rubric</option>
              @for (rb of store.rubrics(); track String(rb['id'])) {
                <option [value]="String(rb['id'])">{{ rb['title'] }}</option>
              }
            </select>
            <input
              type="text"
              [disabled]="store.batchUploading()"
              [(ngModel)]="store.quickDraftLabel"
              name="qDraft"
              class="quick-draft-in"
              placeholder="Draft (opt.)"
              aria-label="Optional draft label for dropped files"
            />
          </div>
        </div>
      </section>

      @if (store.dossierUploadSummary(); as dus) {
        <div
          [class]="'alert row between ' + (dus.failures.length > 0 ? (dus.created.length > 0 ? 'warn' : '') : 'ok')"
          role="status"
        >
          <div class="stack-xs">
            @if (dus.created.length > 0) {
              <div>
                <strong>Created {{ dus.created.length }} {{ dus.created.length === 1 ? 'dossier' : 'dossiers' }}.</strong>
                @for (c of dus.created.slice(0, 5); track c.slug) {
                  <button type="button" class="link-btn alert-link ml-xs" (click)="store.openDossier(c.slug, true)">Open {{ c.title }} →</button>
                }
                @if (dus.created.length > 5) {
                  <span class="tiny-note ml-xs">+ {{ dus.created.length - 5 }} more</span>
                }
              </div>
            }
            @if (dus.failures.length > 0) {
              <div class="tiny-note">
                <strong>Not added ({{ dus.failures.length }}):</strong>
                @for (f of dus.failures; track f.filename + $index) {
                  <div><span class="mono">{{ f.filename }}</span> — {{ f.reason }}</div>
                }
              </div>
            }
          </div>
          <button type="button" class="ghost sm" (click)="store.dossierUploadSummary.set(null)" aria-label="Dismiss upload summary">✕</button>
        </div>
      }

      <lk-agent-prompts-card
        [permissions]="store.gradingPermissions()"
        [questions]="store.gradingQuestions()"
      />

      @if (store.listError()) {
        <div class="alert row between">
          <span>{{ store.listError() }}</span>
          <button type="button" class="sm" (click)="store.retryLoadLists()">Retry</button>
        </div>
      }

      @if (store.createOpen()) {
        <section
          class="card"
          (dragover)="store.onNewDossierCardDragOver($event)"
          (drop)="pageDrop.reset(); store.onNewDossierCardDrop($event)"
        >
          <div class="row between mb-sm">
            <h2 class="mb-0">New Grading Dossier</h2>
            <button type="button" class="ghost sm" (click)="store.createOpen.set(false)">Cancel</button>
          </div>
          <form class="stack" (ngSubmit)="store.createDossier()">
            <div class="form-grid">
              <label class="field grow">
                <span class="label">Title{{ store.newBodyFile ? ' (optional — auto-detected)' : ' *' }}</span>
                <input
                  type="text"
                  [(ngModel)]="store.newTitle"
                  name="dTitle"
                  [placeholder]="store.newBodyFile ? 'Leave blank to auto-detect title & metadata from paper' : 'e.g. Exposée — Jane Doe (or Interviews Batch 1)'"
                  [required]="!store.newBodyFile"
                />
              </label>
              <label class="field">
                <span class="label">Type</span>
                <select [(ngModel)]="store.newDocType" name="dType">
                  <option value="expose">Exposée</option>
                  <option value="thesis">Thesis</option>
                  <option value="manuscript">Manuscript</option>
                  <option value="artifacts">Artifacts only (interviews / data)</option>
                  <option value="other">Other</option>
                </select>
              </label>
              <label class="field small-field">
                <span class="label">Draft label</span>
                <input type="text" [(ngModel)]="store.newDraftLabel" name="dDraft" placeholder="v1" />
              </label>
            </div>

            <div class="form-grid">
              <label class="field grow">
                <span class="label">Rubric (optional)</span>
                <select [(ngModel)]="store.newRubricId" name="dRubric">
                  <option value="">None yet</option>
                  @for (rb of store.rubrics(); track String(rb['id'])) {
                    <option [value]="String(rb['id'])">{{ rb['title'] }}</option>
                  }
                </select>
              </label>
              <label class="field grow">
                <span class="label">Follows previous draft (optional)</span>
                <select [(ngModel)]="store.newFollowsId" name="dFollows">
                  <option value="">None (first draft)</option>
                  @for (d of store.dossiers(); track String(d['source_id'])) {
                    <option [value]="String(d['source_id'])">{{ d['title'] }} ({{ d['slug'] }})</option>
                  }
                </select>
              </label>
            </div>

            <div class="row between upload-row">
              <div class="row">
                <label class="btn sm">
                  {{ store.newBodyFile ? store.newBodyFile.name : 'Choose thesis/manuscript file (.pdf, .md, .txt) — optional' }}
                  <input type="file" accept=".pdf,.md,.txt" class="sr-only" (change)="store.onNewBodyFile($event)" />
                </label>
                @if (store.newBodyFile) {
                  <button type="button" class="ghost sm" (click)="store.newBodyFile = null">Clear file</button>
                } @else {
                  <span class="muted sub-hint">Can be added later (e.g. for interviews or CSVs first).</span>
                }
              </div>
              <div class="row">
                @if (!store.newTitle.trim() && !store.newBodyFile && !store.saving()) {
                  <span class="muted sub-hint">Enter a title or choose a file</span>
                }
                <button type="submit" class="primary" [disabled]="store.saving() || (!store.newTitle.trim() && !store.newBodyFile)">
                  {{ store.saving() ? 'Creating…' : 'Create Dossier' }}
                </button>
              </div>
            </div>
          </form>
        </section>
      }

      <div class="row between filter-strip">
        <div class="row">
          <input
            type="search"
            [value]="store.searchQuery()"
            (input)="store.searchQuery.set($any($event.target).value)"
            class="search-input"
            placeholder="Search dossiers…"
            aria-label="Search dossiers"
          />
          <div class="seg" role="group" aria-label="Grading status filter">
            <button type="button" [class.active]="store.gradeFilter() === 'all'" (click)="store.gradeFilter.set('all')">
              All ({{ store.dossiers().length }})
            </button>
            <button type="button" [class.active]="store.gradeFilter() === 'ungraded'" (click)="store.gradeFilter.set('ungraded')">
              To grade ({{ store.dossiers().length - store.gradedDossiersCount() }})
            </button>
            <button type="button" [class.active]="store.gradeFilter() === 'graded'" (click)="store.gradeFilter.set('graded')">
              Graded ({{ store.gradedDossiersCount() }})
            </button>
          </div>
        </div>
        <div class="row">
          <button type="button" class="pill" [class.active]="store.typeFilter() === 'all'" (click)="store.typeFilter.set('all')">All</button>
          <button type="button" class="pill" [class.active]="store.typeFilter() === 'expose'" (click)="store.typeFilter.set('expose')">Exposée</button>
          <button type="button" class="pill" [class.active]="store.typeFilter() === 'thesis'" (click)="store.typeFilter.set('thesis')">Thesis</button>
          <button type="button" class="pill" [class.active]="store.typeFilter() === 'manuscript'" (click)="store.typeFilter.set('manuscript')">Manuscript</button>
          <button type="button" class="pill" [class.active]="store.typeFilter() === 'artifacts'" (click)="store.typeFilter.set('artifacts')">Artifacts</button>
        </div>
      </div>

      @if (!store.listLoadedOnce() && store.listLoading()) {
        <div class="empty">Loading grading dossiers…</div>
      } @else if (store.filteredDossiers().length === 0) {
        @if (!store.listError()) {
          <div class="empty">
            @if (store.dossiers().length === 0) {
              No grading dossiers yet. Click <strong>+ New Dossier</strong> to upload an exposée/manuscript or start an artifact-only dossier for interviews.
            } @else {
              No dossiers match your current filter.
            }
          </div>
        }
      } @else {
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Dossier</th>
                <th>Status</th>
                <th>Citations</th>
                <th>Grading</th>
                <th class="col-act">Actions</th>
              </tr>
            </thead>
            <tbody>
              @for (d of store.filteredDossiers(); track String(d['source_id'])) {
                <tr>
                  <td>
                    <button type="button" class="link-btn title-link" (click)="store.openDossier(String(d['slug']))">
                      {{ d['title'] }}
                    </button>
                    @if (store.dossierMetaSummary(d); as mSum) {
                      <div class="muted sub-meta-row">{{ mSum }}</div>
                    }
                    <div class="muted sub-meta-row">
                      <span class="chip">{{ store.docTypeLabel(d['doc_type']) }}</span>
                      @if (d['draft_label']) { <span class="chip">{{ d['draft_label'] }}</span> }
                      @if (d['follows_slug']) { <span class="mono">← {{ d['follows_slug'] }}</span> }
                      <span class="mono">{{ d['slug'] }}</span>
                    </div>
                  </td>
                  <td>
                    @if (d['has_body']) {
                      <div>{{ Number(d['pages'] || 0) > 0 ? d['pages'] + ' pp.' : d['lines'] + ' lines' }}</div>
                    } @else {
                      <span class="chip warn-chip">Artifacts only</span>
                    }
                    <div class="muted sub-meta-row">
                      {{ d['attachments_count'] }} {{ Number(d['attachments_count']) === 1 ? 'attachment' : 'attachments' }} ·
                      {{ d['findings_confirmed'] }}/{{ d['findings_total'] }} confirmed
                    </div>
                  </td>
                  <td>
                    @let cs = store.asRecord(d['citation_summary']);
                    @if (Number(cs['total_occurrences'] || 0) > 0) {
                      <div>{{ cs['in_library_refs'] }}/{{ cs['unique_refs'] }} refs in library</div>
                      <div class="muted sub-meta-row">
                        {{ cs['verified_occurrences'] }} verified
                        @if (Number(cs['issue_occurrences'] || 0) > 0) {
                          · <span class="danger-text">{{ cs['issue_occurrences'] }} issues</span>
                        }
                      </div>
                    } @else {
                      <span class="muted">—</span>
                    }
                  </td>
                  <td>
                    @if (d['overall_grade']) {
                      <span class="chip ok-chip">{{ d['overall_grade'] }}</span>
                    }
                    @if (Number(d['rubric_total'] || 0) > 0) {
                      <div class="muted sub-meta-row">{{ d['rubric_marked'] }}/{{ d['rubric_total'] }} criteria</div>
                    } @else if (!d['overall_grade']) {
                      <span class="muted">Ungraded</span>
                    }
                  </td>
                  <td class="col-act">
                    <div class="row nowrap">
                      <lk-export-menu kind="evaluation" [entityId]="String(d['evaluation_id'])" [compact]="true" />
                      @if (store.confirmDeleteDossierSlug() === String(d['slug'])) {
                        <div class="delete-confirm-inline">
                          <span class="danger-text tiny-meta">
                            Permanently deletes thesis file, {{ d['findings_total'] || 0 }} review note(s), marks, grade &amp; chat. Cannot be undone.
                          </span>
                          <div class="row nowrap">
                            <button
                              type="button"
                              class="danger sm"
                              [disabled]="store.deletingDossierSlug() === String(d['slug'])"
                              (click)="store.deleteDossier(String(d['source_id'] || d['slug']), String(d['slug']))"
                            >
                              {{ store.deletingDossierSlug() === String(d['slug']) ? 'Deleting…' : 'Confirm delete' }}
                            </button>
                            <button type="button" class="ghost sm" [disabled]="store.deletingDossierSlug() === String(d['slug'])" (click)="store.confirmDeleteDossierSlug.set('')">Cancel</button>
                          </div>
                        </div>
                      } @else {
                        <button type="button" class="ghost sm danger-text" (click)="store.confirmDeleteDossierSlug.set(String(d['slug']))">Delete</button>
                      }
                    </div>
                  </td>
                </tr>
              }
            </tbody>
          </table>
        </div>
      }
    </div>
  `,
  styles: [
    READER_SHELL_STYLES,
    `
      .page-head h1 { margin-bottom: 0.15rem; }
      .sub-line { margin: 0; font-size: 0.88rem; }
      .sub-meta-row { font-size: 0.78rem; margin-top: 0.2rem; display: flex; align-items: center; gap: 0.35rem; flex-wrap: wrap; }
      .sub-hint { font-size: 0.82rem; }
      .form-grid { display: flex; gap: 0.75rem; flex-wrap: wrap; }
      .small-field { width: 140px; }
      .upload-row { padding-top: 0.35rem; border-top: 1px solid var(--border); }
      .upload-opts { gap: 0.45rem; flex-wrap: wrap; }
      .upload-opts .sm-select { max-width: min(220px, 100%); }
      .sm-select { min-height: 28px; font-size: 0.8rem; padding: 0 0.45rem; }
      .quick-draft-in { width: 92px; min-height: 28px; font-size: 0.8rem; }
      .alert-link { font-size: 0.8rem; color: inherit; text-decoration: underline; }
      .tiny-note { font-size: 0.8rem; }
      .tiny-meta { font-size: 0.74rem; }
      .filter-strip { margin-bottom: 0.9rem; gap: 0.65rem; }
      .search-input { width: 260px; }
      .col-act { width: 1%; white-space: nowrap; text-align: right; }
      .title-link { font-size: 0.94rem; }
      .warn-chip { background: var(--warn-bg); color: var(--warn-fg); border-color: var(--warn-fg); }
      .ok-chip { background: var(--ok-bg); color: var(--ok-fg); border-color: var(--ok-fg); }
      .delete-confirm-inline { display: flex; flex-direction: column; align-items: flex-end; gap: 0.3rem; max-width: 280px; white-space: normal; text-align: right; }
    `,
  ],
})
export class DossiersListComponent {
  readonly store = inject(GradingStore);
  readonly String = String;
  readonly Number = Number;
  readonly quickRubricSelect = viewChild<ElementRef<HTMLSelectElement>>('quickRubricSelect');

  constructor() {
    afterRenderEffect(() => {
      const el = this.quickRubricSelect()?.nativeElement;
      const rubrics = this.store.rubrics();
      const wanted = this.store.quickRubricId();
      if (!el) return;
      const valid = wanted && rubrics.some((r) => String(r['id'] ?? '') === wanted) ? wanted : '';
      if (el.value !== valid) el.value = valid;
    });
  }
}

import { Component, DestroyRef, ElementRef, HostListener, computed, effect, inject, signal, untracked } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { map } from 'rxjs';
import { AbstractPreview, buildAbstractPreview } from '../../core/abstract-preview';
import { ApiService } from '../../core/api.service';
import { CheckService } from '../../core/check.service';
import { CiteModalService } from '../../core/cite-modal.service';
import { EventsService } from '../../core/events.service';
import { ToastService } from '../../core/toast.service';
import { PROFILE_FIELD_OPTIONS, extractError, slugify } from '../../core/ui-utils';
import { WorkspaceStateService } from '../../core/workspace-state.service';
import { ExportMenuComponent } from '../../shared/export-menu.component';
import { BatchConfirmModalComponent } from './batch-confirm-modal.component';
import { ReviewCellInspectorComponent } from './review-cell-inspector.component';
import { AddReviewColumnEvent, ReviewConfigFormComponent } from './review-config-form.component';
import { ReviewGridComponent } from './review-grid.component';
import {
  ReviewScreeningBatchState,
  ReviewScreeningComponent,
  ReviewScreeningFilters,
  ReviewScreeningRowState,
  ReviewScreeningScope,
} from './review-screening.component';
import { ReviewSynthesizeComponent } from './review-synthesize.component';
import { REVIEWS_SHARED_STYLES } from './reviews-shared.styles';
import {
  BatchConfirmKind,
  BlindCellInfo,
  BlindDiff,
  COLUMN_PRESETS,
  ColumnPresetMeta,
  GridSortMode,
  OFFLINE_AGENT_TOOLTIP,
  PRESET_COLUMNS,
  PendingBatchConfirm,
  PicotsPreset,
  REVIEWS_SSE_TABLES,
  ReviewColumn,
  ReviewStep,
  ScreenStatusFilter,
  ScreeningStatus,
  SelectedCell,
  buildBatchConfirmDetails,
  buildReviewRqOptions,
  extractBlindData,
  extractReviewScopeCollections,
  filterCandidatesByCollections,
  formatRqColumnLabel,
  getColumnPresetMeta,
  mergeScopeCollections,
  normalizeQuestionText,
  parseCompareBlindResponse,
  parseReviewQuestions,
  parseStepParam,
  planScreeningAction,
  resolveQuestionLabel,
  resolveScreeningReason,
  sortGridRows,
  statusIconMeta,
  stepToParam,
  syncColumnsWithQuestions,
} from './review-helpers';

export { PROFILE_FIELD_OPTIONS } from '../../core/ui-utils';
export {
  COLUMN_PRESETS,
  OFFLINE_AGENT_TOOLTIP,
  buildBatchConfirmDetails,
  buildReviewRqOptions,
  extractBlindData,
  extractReviewScopeCollections,
  filterCandidatesByCollections,
  formatRqColumnLabel,
  formatSourceAuthorsShort,
  getColumnPresetMeta,
  mergeScopeCollections,
  normalizeQuestionText,
  parseCompareBlindResponse,
  parseReviewQuestions,
  parseStepParam,
  planScreeningAction,
  resolveQuestionLabel,
  resolveScreeningReason,
  sortGridRows,
  statusIconMeta,
  stepToParam,
  summarizeCellBadge,
  syncColumnsWithQuestions,
} from './review-helpers';
export type {
  BatchConfirmDetails,
  BatchConfirmKind,
  BlindCellInfo,
  BlindDiff,
  BlindSourceEntry,
  ColumnPresetMeta,
  GridSortMode,
  PendingBatchConfirm,
  ReviewColumn,
  ReviewRqOption,
  ReviewStep,
  ScreenStatusFilter,
  ScreeningStatus,
  SelectedCell,
  StatusIconKind,
  StatusIconMeta,
  SyncColumnsOptions,
} from './review-helpers';

@Component({
  selector: 'lk-reviews',
  standalone: true,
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
    <div class="page-wrap" [class.wide-wrap]="Boolean(activeSlug()) && (step() === 'grid' || (step() === 'scope' && Boolean(selectedSourceCard())))">
      @if (error()) {
        <div class="alert row between">
          <span>{{ error() }}</span>
          <button type="button" class="ghost sm" (click)="error.set('')">Dismiss</button>
        </div>
      }

      @if (refreshError()) {
        <div class="alert warn row between" role="alert">
          <span>Refresh failed: {{ refreshError() }}</span>
          <div class="row nowrap">
            <button type="button" class="sm" (click)="retryLoadDetail()">Retry</button>
            <button type="button" class="ghost sm" (click)="refreshError.set('')">Dismiss</button>
          </div>
        </div>
      }

      @if (!activeSlug()) {
        <!-- List View -->
        <header class="page-head row between">
          <div>
            <h1>Literature Reviews</h1>
            <p class="muted mb-0">{{ reviewList().length }} {{ reviewList().length === 1 ? 'review' : 'reviews' }}</p>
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
                  <input
                    type="text"
                    [(ngModel)]="newTitle"
                    name="ntitle"
                    placeholder="e.g. Sleep duration and executive function"
                    required
                  />
                </label>
                <label class="field slug-field">
                  <span class="label">Slug (optional)</span>
                  <input
                    type="text"
                    [(ngModel)]="newSlug"
                    name="nslug"
                    [placeholder]="slugify(newTitle) || 'sleep-review'"
                  />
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
                <select
                  id="new-review-preset"
                  [(ngModel)]="newPreset"
                  name="npreset"
                  aria-describedby="new-review-preset-explain"
                >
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

              @if (collections().length > 0) {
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
                    @for (col of collections(); track col['id'] || col['name']) {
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
                <button type="submit" class="primary" [disabled]="saving() || !newTitle.trim()">
                  {{ saving() ? 'Creating…' : 'Create Review' }}
                </button>
              </div>
            </form>
          </section>
        }

        @if (reviewList().length === 0) {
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
                @for (r of reviewList(); track r['id']) {
                  <tr>
                    <td>
                      <button type="button" class="link-btn" (click)="openReview(String(r['slug']))">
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
                      {{ reviewQuestionsCount(r) }} RQs · {{ reviewColumnsCount(r) }} columns
                      @let rScopeCols = reviewScopeCollections(r);
                      @if (rScopeCols.length > 0) {
                        · {{ rScopeCols.join(', ') }}
                      }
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
      } @else if (grid(); as g) {
        <!-- Literature Review Detail: 3-Step Stepper -->
        <header class="detail-head">
          <div class="row between">
            <div class="row">
              <button type="button" class="ghost sm" (click)="backToList()">← Reviews</button>
              <span class="muted mono">{{ reviewSlug(g) }}</span>
            </div>
            <div class="row">
              <button type="button" class="sm" [class.active-toggle]="configOpen()" (click)="toggleConfig(g)">
                {{ configOpen() ? 'Close Config' : 'Config' }}
              </button>
              <lk-export-menu
                kind="review"
                [entityId]="reviewId(g)"
                [includeCsv]="true"
                [compact]="true"
              />
              @if (!confirmDeleteReview()) {
                <button type="button" class="ghost sm danger-text" (click)="confirmDeleteReview.set(true)">
                  Delete review
                </button>
              }
            </div>
          </div>
          <h1 class="detail-title">{{ reviewTitle(g) }}</h1>

          @if (confirmDeleteReview()) {
            <div class="delete-confirm-bar row between mt-xs" role="alert">
              <span>
                Delete review <strong>“{{ reviewTitle(g) }}”</strong>? This permanently removes
                <strong>{{ inclusionsCount(g) }}</strong> screening decision(s) (extracted findings are kept).
                This cannot be undone.
              </span>
              <div class="row nowrap">
                <button type="button" class="danger sm" [disabled]="mutating()" (click)="deleteReview(reviewId(g))">
                  {{ mutating() ? 'Deleting…' : 'Confirm delete' }}
                </button>
                <button type="button" class="ghost sm" [disabled]="mutating()" (click)="confirmDeleteReview.set(false)">
                  Cancel
                </button>
              </div>
            </div>
          }
        </header>

        @if (configOpen()) {
          <lk-review-config-form
            [title]="cfgTitle"
            [questionsText]="cfgQuestionsText"
            [includeText]="cfgIncludeText"
            [excludeText]="cfgExcludeText"
            [appraisal]="cfgAppraisal"
            [scopeCollections]="cfgScopeCollections()"
            [columns]="cfgColumns()"
            [collections]="collections()"
            [columnFindingCounts]="cfgColumnFindingCounts()"
            [saving]="saving()"
            (titleChange)="cfgTitle = $event"
            (questionsTextChange)="cfgQuestionsText = $event; onCfgQuestionsChanged($event, g)"
            (includeTextChange)="cfgIncludeText = $event"
            (excludeTextChange)="cfgExcludeText = $event"
            (appraisalChange)="cfgAppraisal = $event"
            (clearScopeCollections)="cfgScopeCollections.set([])"
            (toggleScopeCollection)="toggleCfgScopeCollection($event)"
            (columnLabelChange)="updateCfgColLabel($event.index, $event.label)"
            (removeColumn)="confirmRemoveCfgCol($event)"
            (addColumn)="onAddCfgCol($event)"
            (save)="saveConfig(reviewId(g))"
            (close)="configOpen.set(false)"
          />
        }

        <!-- 3-Step Stepper -->
        <nav class="stepper" aria-label="Review workflow steps">
          <button type="button" class="step-btn" [class.active]="step() === 'scope'" (click)="setStep('scope')">
            <span class="step-num">1</span>
            <span>Scope &amp; Screening</span>
            <span class="step-meta">{{ gridRows(g).length }} included</span>
          </button>
          <span class="step-sep" aria-hidden="true">·</span>
          <button type="button" class="step-btn" [class.active]="step() === 'grid'" (click)="setStep('grid')">
            <span class="step-num">2</span>
            <span>Extraction Grid</span>
            <span class="step-meta">{{ gridRows(g).length }} × {{ gridColumns(g).length }}</span>
          </button>
          <span class="step-sep" aria-hidden="true">·</span>
          <button type="button" class="step-btn" [class.active]="step() === 'synthesize'" (click)="setStep('synthesize')">
            <span class="step-num">3</span>
            <span>Synthesize &amp; Export</span>
            <span class="step-meta">{{ linkedSyntheses().length }} findings</span>
          </button>
        </nav>

        <!-- STEP 1: Scope & Screening -->
        @if (step() === 'scope') {
          <lk-review-screening
            [scope]="screeningScope()"
            [filters]="screeningFilters()"
            [candidates]="filteredCandidates()"
            [collections]="collections()"
            [statusBySource]="screeningStatusBySource()"
            [abstracts]="gridAbstracts()"
            [rowState]="screeningRowState()"
            [batchState]="screeningBatchState()"
            (requestScreenAbstracts)="requestBatchConfirm('screen_abstracts', g)"
            (stopReviewScreen)="stopReviewScreen()"
            (clearScopeCollections)="setReviewScopeCollections(g, [])"
            (toggleScopeCollection)="toggleReviewScopeCollection(g, $event)"
            (filterQueryChange)="screenFilter.set($event)"
            (toggleUndecidedOnly)="toggleUndecidedOnly()"
            (toggleShowAbstracts)="toggleShowAbstracts()"
            (toggleStatusFilter)="toggleStatusFilter($event)"
            (clearFilters)="clearScreeningFilters()"
            (focusSource)="focusedSourceId.set($event)"
            (openSource)="cite.openSource($event)"
            (toggleSourceCard)="toggleSourceCard($event)"
            (closeSourceCard)="closeSourceCard()"
            (clearRowError)="clearRowError($event)"
            (reasonDraftChange)="setReasonDraft($event.sourceId, $event.value)"
            (saveReason)="saveReasonIfChanged(reviewId(g), $event.sourceId, $event.sourceSlug, $event.status)"
            (decideSource)="decideSource(reviewId(g), $event.sourceId, $event.sourceSlug, $event.decision, $event.proposalId)"
          />
        }

        <!-- STEP 2: Extraction Grid -->
        @if (step() === 'grid') {
          <lk-review-grid
            [rows]="gridRows(g)"
            [columns]="gridColumns(g)"
            [gridSort]="gridSort()"
            [online]="wsState.online()"
            [launchingJob]="launchingJob()"
            [comparingBlind]="comparingBlind()"
            [blindChecked]="blindChecked()"
            [blindHasData]="blindHasData()"
            [blindComparedCount]="blindComparedCount()"
            [blindDiffs]="blindDiffs()"
            [blindBySource]="blindDataMemo().bySource"
            [papers]="papers()"
            [selectedCell]="selectedCell()"
            [activeGridCellPos]="activeGridCellPos()"
            (gridSortChange)="gridSort.set($event)"
            (requestBatch)="requestBatchConfirm($event, g)"
            (compareBlind)="compareBlind(reviewId(g))"
            (dismissBlind)="blindChecked.set(false)"
            (openSource)="cite.openSource($event)"
            (openCellByIds)="openCellByIds(g, $event.sourceId, $event.colKey)"
            (selectCell)="selectCell($event.row, $event.col, $event.rIdx, $event.cIdx)"
            (activeGridCellPosChange)="activeGridCellPos.set($event)"
          >
            @if (selectedCell(); as sc) {
              <lk-review-cell-inspector
                inspector
                [selectedCell]="sc"
                [profileCell]="currentProfileCell()"
                [findingCells]="currentFindingCells()"
                [blindCell]="currentBlindCell()"
                [appraisal]="reviewOption(g, 'appraisal')"
                [mutating]="mutating()"
                [cellSourceQuotes]="cellSourceQuotes()"
                [editingProfileCell]="editingProfileCell()"
                [profileEditValue]="profileEditValue"
                [editingFindingId]="editingFindingId()"
                [editFindingStatement]="editFindingStatement"
                [editFindingStance]="editFindingStance"
                [addingFindingOpen]="addingFindingOpen()"
                [addFindingStatement]="addFindingStatement"
                [addFindingStance]="addFindingStance"
                [addFindingQuoteId]="addFindingQuoteId"
                [addFindingQuoteText]="addFindingQuoteText"
                [rejectTarget]="rejectTarget()"
                [rejectNote]="rejectNote"
                [confirmDeleteCellKey]="confirmDeleteCellKey()"
                (profileEditValueChange)="profileEditValue = $event"
                (editFindingStatementChange)="editFindingStatement = $event"
                (editFindingStanceChange)="editFindingStance = $event"
                (addFindingStatementChange)="addFindingStatement = $event"
                (addFindingStanceChange)="addFindingStance = $event"
                (addFindingQuoteIdChange)="addFindingQuoteId = $event"
                (addFindingQuoteTextChange)="addFindingQuoteText = $event"
                (rejectNoteChange)="rejectNote = $event"
                (close)="closeCellInspector()"
                (openSource)="cite.openSource($event.slug, $event.opts)"
                (openQuoteRef)="openQuoteRef($event.sourceSlug, $event.quoteId)"
                (openQuoteObj)="openQuoteObj($event.sourceSlug, $event.quote)"
                (openFindingInCheck)="openFindingInCheck($event)"
                (approveProfileCell)="approveProfileCell(sc.sourceId, sc.colKey)"
                (startEditProfileCell)="startEditProfileCell(currentProfileCell())"
                (cancelEditProfileCell)="editingProfileCell.set(false)"
                (saveProfileCellEdit)="saveProfileCellEdit(sc, currentProfileCell())"
                (rejectProfileCell)="rejectProfileCell(sc.sourceId, sc.colKey)"
                (deleteProfileCell)="deleteProfileCell(sc.sourceId, sc.colKey)"
                (approveFinding)="approveFinding($event)"
                (startEditFinding)="startEditFinding($event)"
                (cancelEditFinding)="editingFindingId.set('')"
                (saveFindingEdit)="saveFindingEdit($event)"
                (rejectFinding)="rejectFinding($event)"
                (deleteFindingCell)="deleteFindingCell($event)"
                (openAddFindingForm)="openAddFindingForm(sc)"
                (cancelAddFinding)="addingFindingOpen.set(false)"
                (submitAddFinding)="submitAddFinding(reviewId(g), sc)"
                (openRejectTarget)="openRejectTarget($event)"
                (cancelReject)="cancelReject()"
                (requestDeleteCell)="requestDeleteCell($event)"
                (cancelDeleteCell)="confirmDeleteCellKey.set('')"
              />
            }
          </lk-review-grid>
        }

        <!-- STEP 3: Synthesize & Export -->
        @if (step() === 'synthesize') {
          <lk-review-synthesize
            [includedCount]="gridRows(g).length"
            [rqOptions]="synthRqOptions()"
            [linkedSyntheses]="linkedSyntheses()"
            [rqLabelById]="rqLabelById()"
            [saving]="saving()"
            [exportingCsv]="exportingCsv()"
            [sfStatement]="sfStatement"
            [sfAnswerRqId]="sfAnswerRqId"
            [sfGradeLevel]="sfGradeLevel"
            [sfGradeBasis]="sfGradeBasis"
            (sfStatementChange)="sfStatement = $event"
            (sfAnswerRqIdChange)="sfAnswerRqId = $event"
            (sfGradeLevelChange)="sfGradeLevel = $event"
            (sfGradeBasisChange)="sfGradeBasis = $event"
            (openInSynth)="openInSynth(reviewSlug(g))"
            (exportCsv)="exportReviewCsv(g)"
            (saveSynthFinding)="saveSynthFinding(reviewId(g))"
            (openItem)="cite.openItem($event)"
          />
        }
      } @else {
        <div class="empty">
          @if (loading()) {
            Loading review…
          } @else {
            Review not found. <button type="button" class="link-btn" (click)="backToList()">Return to Reviews</button>
          }
        </div>
      }
      @if (pendingBatchConfirm(); as dlg) {
        <lk-batch-confirm-modal
          [dialog]="dlg"
          [launching]="launchingJob()"
          [screeningReview]="screeningReview()"
          (confirm)="confirmBatchAction()"
          (cancel)="cancelBatchConfirm()"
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
      .danger-text { color: var(--danger-fg); }
      .preset-explain {
        margin-top: 0.25rem;
        padding: 0.5rem 0.65rem;
        border: 1px solid var(--border);
        border-radius: var(--radius-sm);
        background: var(--surface-2);
        display: flex;
        flex-direction: column;
        gap: 0.35rem;
      }
      .preset-summary { font-size: 0.82rem; color: var(--text); line-height: 1.4; }
      .preset-cols-preview {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 0.3rem;
        font-size: 0.78rem;
      }
      .preset-col-chip { font-size: 0.74rem; padding: 0.08rem 0.42rem; }
      .preset-col-finding { background: var(--accent-soft); color: var(--accent); border-color: var(--accent); }

      .delete-confirm-bar {
        padding: 0.6rem 0.8rem;
        border: 1px solid var(--danger-fg);
        border-radius: var(--radius-sm);
        background: var(--danger-bg);
        color: var(--danger-fg);
        font-size: 0.86rem;
      }

      .stepper {
        display: flex;
        align-items: center;
        gap: 0.45rem;
        flex-wrap: wrap;
        padding: 0.5rem 0.2rem;
        margin-bottom: 1rem;
        border-bottom: 1px solid var(--border);
      }
      .step-btn {
        display: inline-flex;
        align-items: center;
        gap: 0.45rem;
        padding: 0.35rem 0.75rem;
        border-radius: 999px;
        border: 1px solid transparent;
        background: transparent;
        color: var(--muted);
        font-weight: 550;
      }
      .step-btn:hover { background: var(--hover); color: var(--text); border-color: transparent; }
      .step-btn.active {
        background: var(--accent-soft);
        color: var(--accent);
        border-color: var(--accent);
      }
      .step-num {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 20px;
        height: 20px;
        border-radius: 999px;
        font-size: 0.74rem;
        font-weight: 700;
        background: var(--surface-2);
        color: var(--text);
      }
      .step-btn.active .step-num { background: var(--accent); color: var(--accent-ink); }
      .step-meta { font-size: 0.76rem; color: var(--muted); font-weight: 450; }
      .step-sep { color: var(--border-strong); }
    `,
  ],
})
export class ReviewsComponent {
  private readonly api = inject(ApiService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly events = inject(EventsService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);
  private readonly check = inject(CheckService);
  private readonly el: ElementRef<HTMLElement> = inject(ElementRef);
  readonly wsState = inject(WorkspaceStateService);
  readonly cite = inject(CiteModalService);
  readonly String = String;
  readonly Boolean = Boolean;
  readonly slugify = (text: string) => slugify(text, 48);

  readonly activeSlug = toSignal(
    this.route.paramMap.pipe(map((pm) => pm.get('slug') ?? '')),
    { initialValue: '' },
  );
  private readonly queryParamMap = toSignal(this.route.queryParamMap);

  readonly createOpen = signal(false);
  readonly configOpen = signal(false);
  readonly confirmDeleteReview = signal(false);
  readonly pendingBatchConfirm = signal<PendingBatchConfirm | null>(null);
  readonly step = signal<ReviewStep>('scope');
  readonly loading = signal(false);
  readonly saving = signal(false);
  readonly mutating = signal(false);
  readonly comparingBlind = signal(false);
  readonly launchingJob = signal(false);
  readonly exportingCsv = signal(false);
  readonly error = signal('');
  readonly refreshError = signal('');

  readonly reviews = signal<Record<string, unknown>[]>([]);
  readonly papers = signal<Record<string, unknown>[]>([]);
  readonly collections = signal<Record<string, unknown>[]>([]);
  readonly inclusionProposals = signal<Record<string, unknown>[]>([]);
  readonly vaultItems = signal<Record<string, unknown>[]>([]);

  readonly grid = signal<Record<string, unknown> | null>(null);
  private readonly rawSelectedCellKey = signal<{ sourceId: string; colKey: string } | null>(null);
  readonly rejectTarget = signal('');
  readonly confirmDeleteCellKey = signal('');
  readonly blindDiffs = signal<BlindDiff[]>([]);
  readonly blindChecked = signal(false);
  readonly blindHasData = signal(false);
  readonly blindComparedCount = signal(0);
  private readonly extraBlindPayload = signal<unknown>(null);

  // Create form fields
  readonly columnPresets = COLUMN_PRESETS;
  newTitle = '';
  newSlug = '';
  newRqsText = '';
  newPreset: PicotsPreset = 'picots';
  newAppraisal = false;
  readonly newScopeCollections = signal<string[]>([]);

  activePresetMeta(): ColumnPresetMeta {
    return getColumnPresetMeta(this.newPreset);
  }

  previewFindingColsLabel(): string {
    const count = parseReviewQuestions(this.newRqsText).length;
    const prefix = this.activePresetMeta().columns.length > 0 ? '+ ' : '';
    if (count === 0) return `${prefix}Key Finding`;
    return count === 1 ? `${prefix}1 RQ finding` : `${prefix}${count} RQ findings`;
  }

  // Config editor fields
  cfgTitle = '';
  cfgQuestionsText = '';
  cfgIncludeText = '';
  cfgExcludeText = '';
  cfgAppraisal = false;
  readonly cfgScopeCollections = signal<string[]>([]);
  readonly cfgColumns = signal<ReviewColumn[]>([]);

  // Screening filter, status toggles, keyboard focus, per-row drafts & errors
  readonly screenFilter = signal('');
  readonly undecidedOnly = signal(false);
  readonly screenStatusFilter = signal<ScreenStatusFilter>('all');
  readonly focusedSourceId = signal('');
  readonly focusedRowAnnouncement = signal('');
  readonly selectedSourceCardId = signal('');
  readonly showAbstracts = signal(true);
  readonly collapsedAbstracts = signal<Set<string>>(new Set());
  private readonly expandedWhenHidden = signal<Set<string>>(new Set());
  private readonly reasonDrafts = signal<Record<string, string>>({});
  private readonly reasonStatuses = signal<Record<string, 'saving' | 'saved'>>({});
  private readonly busySources = signal<Record<string, boolean>>({});
  readonly rowErrors = signal<Record<string, string>>({});
  readonly screeningReview = signal(false);
  readonly screeningReviewId = signal('');
  readonly screenProgress = signal<{ current: number; total: number; included: number; excluded: number } | null>(null);
  private cancelReviewScreen = false;

  // Grid sorting & roving focus
  readonly gridSort = signal<GridSortMode>('title');
  readonly activeGridCellPos = signal('0:0');

  // Cell inspector inline edit / add state (U6-8)
  readonly editingProfileCell = signal(false);
  profileEditValue = '';
  readonly editingFindingId = signal('');
  editFindingStatement = '';
  editFindingStance = '';
  readonly addingFindingOpen = signal(false);
  addFindingStatement = '';
  addFindingStance = '';
  addFindingQuoteId = '';
  addFindingQuoteText = '';
  readonly cellSourceQuotes = signal<Record<string, unknown>[]>([]);

  // Reject form state (strictly records rejection verdict + required check_note)
  rejectNote = '';

  // Step 3 Synthesized Finding form
  sfStatement = '';
  sfAnswerRqId = '';
  sfGradeLevel = '';
  sfGradeBasis = '';

  private baseLoadSeq = 0;
  private detailLoadSeq = 0;
  private addFindingQuotesSeq = 0;
  private sseReloadTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingSseReloadAfterScreen = false;
  private cfgPrevQuestions: string[] = [];
  private cfgRemovedColKeys = new Set<string>();
  private cfgResolvedRqIdByLine = new Map<string, string>();
  private reasonStatusTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private previewCache = new Map<string, { abs: string; reason: string; preview: AbstractPreview }>();

  readonly reviewList = computed(() => this.reviews().filter((r) => r['kind'] !== 'evaluation'));

  readonly vaultRqs = computed(() =>
    this.vaultItems().filter(
      (it) =>
        it['kind'] === 'question' &&
        !it['retracted'] &&
        String(it['check_state'] ?? '') !== 'rejected',
    ),
  );

  readonly rqLabelById = computed<Map<string, string>>(() => {
    const byId = new Map<string, string>();
    for (const it of this.vaultItems()) {
      if (it['kind'] === 'question' && it['id'] && it['statement']) {
        byId.set(String(it['id']), String(it['statement']));
      }
    }
    return byId;
  });

  readonly sortedGridRows = computed<Record<string, unknown>[]>(() => {
    const g = this.grid();
    if (!g) return [];
    const raw = (g['rows'] as Record<string, unknown>[] | undefined) ?? [];
    return sortGridRows(raw, this.gridSort());
  });

  readonly gridColumnsList = computed<Record<string, unknown>[]>(() => {
    const g = this.grid();
    return ((g?.['review'] as Record<string, unknown> | undefined)?.['columns'] as Record<string, unknown>[] | undefined) ?? [];
  });

  readonly gridRowsById = computed<Map<string, Record<string, unknown>>>(() => {
    const map = new Map<string, Record<string, unknown>>();
    for (const row of this.sortedGridRows()) {
      const sid = String(row['source_id'] ?? '');
      if (sid) map.set(sid, row);
    }
    return map;
  });

  readonly blindDataMemo = computed(() => extractBlindData(this.grid(), this.extraBlindPayload()));

  readonly inclusionsBySource = computed<Map<string, Record<string, unknown>>>(() => {
    const map = new Map<string, Record<string, unknown>>();
    const g = this.grid();
    const inclusions = (g?.['inclusions'] as Record<string, unknown>[] | undefined) ?? [];
    for (const inc of inclusions) {
      const sid = String(inc['source_id'] ?? '');
      if (sid) map.set(sid, inc);
    }
    return map;
  });

  readonly proposalsBySource = computed<Map<string, Record<string, unknown>>>(() => {
    const map = new Map<string, Record<string, unknown>>();
    const g = this.grid();
    if (!g) return map;
    const revId = this.reviewId(g);
    const revSlug = this.reviewSlug(g);
    for (const p of this.inclusionProposals()) {
      const tid = String(p['target_id'] ?? '');
      const sep = tid.indexOf(':');
      if (sep <= 0) continue;
      const prefix = tid.slice(0, sep);
      const suffix = tid.slice(sep + 1);
      if (!suffix) continue;
      if ((revId && prefix === revId) || (revSlug && prefix === revSlug)) {
        if (!map.has(suffix)) map.set(suffix, p);
      }
    }
    return map;
  });

  readonly selectedCell = computed<SelectedCell | null>(() => {
    const key = this.rawSelectedCellKey();
    if (!key) return null;
    const row = this.gridRowsById().get(key.sourceId);
    const col = this.gridColumnsList().find((c) => String(c['key'] ?? '') === key.colKey);
    if (!row || !col) return null;
    return {
      sourceId: String(row['source_id']),
      sourceSlug: String(row['slug']),
      sourceTitle: String(row['title']),
      colKey: String(col['key']),
      colLabel: String(col['label'] || col['key']),
      colKind: String(col['kind'] || 'finding'),
    };
  });

  readonly synthRqOptions = computed(() => {
    const g = this.grid();
    return buildReviewRqOptions(g ? this.reviewQuestions(g) : [], this.vaultRqs());
  });

  readonly linkedSyntheses = computed(() => {
    const g = this.grid();
    if (!g) return [];
    const revId = this.reviewId(g);
    const fromGrid = (g['syntheses'] as Record<string, unknown>[] | undefined) ?? [];
    const fromItems = this.vaultItems().filter(
      (it) => it['kind'] === 'synthesized' && !it['retracted'] && String(it['review_id'] ?? '') === revId,
    );
    const seen = new Set<string>();
    const merged: Record<string, unknown>[] = [];
    for (const it of [...fromGrid, ...fromItems]) {
      const id = String(it['id'] ?? '');
      if (id && !seen.has(id)) {
        seen.add(id);
        merged.push(it);
      }
    }
    return merged;
  });

  readonly activeScopeCollections = computed(() => extractReviewScopeCollections(this.grid()));

  readonly scopedPapers = computed(() =>
    filterCandidatesByCollections(this.papers(), this.activeScopeCollections(), this.collections()),
  );

  readonly outOfScopeDecidedCount = computed(() => {
    if (this.activeScopeCollections().length === 0) return 0;
    const inScope = new Set(this.scopedPapers().map((p) => String(p['id'])));
    let count = 0;
    for (const src of this.papers()) {
      const sid = String(src['id']);
      if (inScope.has(sid)) continue;
      const st = this.candidateStatus(sid, String(src['slug']));
      if (st.owner === 'human' && (st.decision === 'include' || st.decision === 'exclude')) {
        count++;
      }
    }
    return count;
  });

  readonly selectedSourceCard = computed(() => {
    const id = this.selectedSourceCardId();
    if (!id) return null;
    return this.filteredCandidates().find((p) => String(p['id']) === id) ?? null;
  });

  readonly filteredCandidates = computed(() => {
    const q = this.screenFilter().trim().toLowerCase();
    const undOnly = this.undecidedOnly();
    const stFilter = this.screenStatusFilter();
    const list = [...this.scopedPapers()].sort((a, b) =>
      String(a['title'] ?? a['slug'] ?? '').localeCompare(String(b['title'] ?? b['slug'] ?? ''), undefined, {
        numeric: true,
        sensitivity: 'base',
      }),
    );
    return list.filter((p) => {
      const sid = String(p['id']);
      const sslug = String(p['slug']);
      const st = this.candidateStatus(sid, sslug);
      if (undOnly && (st.cssClass === 'included' || st.cssClass === 'excluded')) return false;
      if (stFilter !== 'all' && st.cssClass !== stFilter) return false;
      if (!q) return true;
      const authors = Array.isArray(p['authors']) ? (p['authors'] as unknown[]).join(' ') : String(p['authors'] ?? '');
      const hay = `${p['title'] ?? ''} ${sslug} ${p['year'] ?? ''} ${authors}`.toLowerCase();
      return hay.includes(q);
    });
  });

  readonly screeningStats = computed(() => {
    let included = 0;
    let excluded = 0;
    let proposed = 0;
    let undecided = 0;
    for (const src of this.scopedPapers()) {
      const st = this.candidateStatus(String(src['id']), String(src['slug']));
      if (st.cssClass === 'included') included++;
      else if (st.cssClass === 'excluded') excluded++;
      else if (st.cssClass === 'proposed') proposed++;
      else undecided++;
    }
    return { included, excluded, proposed, undecided };
  });

  readonly screenableCandidates = computed(() =>
    this.scopedPapers().filter((src) => {
      const st = this.candidateStatus(String(src['id']), String(src['slug']));
      return st.cssClass === 'undecided';
    }),
  );

  readonly cfgColumnFindingCounts = computed<Record<string, number>>(() => {
    const g = this.grid();
    return g ? this.allColumnDataCounts(g) : {};
  });

  readonly gridAbstracts = computed<Record<string, { text?: string; is_abstract?: boolean }>>(() => {
    const g = this.grid();
    return (g?.['abstracts'] as Record<string, { text?: string; is_abstract?: boolean }> | undefined) ?? {};
  });

  readonly screeningScope = computed<ReviewScreeningScope>(() => {
    const g = this.grid();
    if (!g) {
      return {
        reviewId: '',
        questionLabels: [],
        includeCriteria: [],
        excludeCriteria: [],
        activeCollections: [],
        outOfScopeDecidedCount: 0,
        totalPapersCount: this.papers().length,
        scopedPapersCount: this.scopedPapers().length,
        screenableCount: this.screenableCandidates().length,
      };
    }
    return {
      reviewId: this.reviewId(g),
      questionLabels: this.reviewQuestionLabels(g),
      includeCriteria: this.criteriaList(g, 'include'),
      excludeCriteria: this.criteriaList(g, 'exclude'),
      activeCollections: this.activeScopeCollections(),
      outOfScopeDecidedCount: this.outOfScopeDecidedCount(),
      totalPapersCount: this.papers().length,
      scopedPapersCount: this.scopedPapers().length,
      screenableCount: this.screenableCandidates().length,
    };
  });

  readonly screeningFilters = computed<ReviewScreeningFilters>(() => ({
    query: this.screenFilter(),
    undecidedOnly: this.undecidedOnly(),
    showAbstracts: this.showAbstracts(),
    statusFilter: this.screenStatusFilter(),
    stats: this.screeningStats(),
  }));

  readonly screeningRowState = computed<ReviewScreeningRowState>(() => ({
    focusedSourceId: this.focusedSourceId(),
    focusedRowAnnouncement: this.focusedRowAnnouncement(),
    selectedSourceCardId: this.selectedSourceCardId(),
    reasonDrafts: this.reasonDrafts(),
    reasonStatuses: this.reasonStatuses(),
    busySources: this.busySources(),
    rowErrors: this.rowErrors(),
  }));

  readonly screeningBatchState = computed<ReviewScreeningBatchState>(() => ({
    screeningReview: this.screeningReview(),
    screeningReviewId: this.screeningReviewId(),
    progress: this.screenProgress(),
    launchingJob: this.launchingJob(),
    mutating: this.mutating(),
  }));

  readonly screeningStatusBySource = computed<Map<string, ScreeningStatus>>(() => {
    const map = new Map<string, ScreeningStatus>();
    for (const src of this.filteredCandidates()) {
      const sid = String(src['id']);
      map.set(sid, this.candidateStatus(sid, String(src['slug'])));
    }
    return map;
  });

  readonly currentProfileCell = computed<Record<string, unknown> | null>(() => {
    const g = this.grid();
    const sc = this.selectedCell();
    return g && sc ? this.activeProfileCell(g, sc) : null;
  });

  readonly currentFindingCells = computed<Record<string, unknown>[]>(() => {
    const g = this.grid();
    const sc = this.selectedCell();
    return g && sc ? this.activeFindingCells(g, sc) : [];
  });

  readonly currentBlindCell = computed<BlindCellInfo | null>(() => {
    const g = this.grid();
    const sc = this.selectedCell();
    return g && sc ? this.activeBlindCell(g, sc) : null;
  });

  private clearReasonStatusTimers(): void {
    for (const timer of this.reasonStatusTimers.values()) {
      clearTimeout(timer);
    }
    this.reasonStatusTimers.clear();
  }

  private clearSseReloadTimer(): void {
    if (this.sseReloadTimer !== null) {
      clearTimeout(this.sseReloadTimer);
      this.sseReloadTimer = null;
    }
  }

  private resetInspectorSubforms(): void {
    ++this.addFindingQuotesSeq;
    this.rejectTarget.set('');
    this.rejectNote = '';
    this.confirmDeleteCellKey.set('');
    this.editingProfileCell.set(false);
    this.editingFindingId.set('');
    this.addingFindingOpen.set(false);
    this.cellSourceQuotes.set([]);
  }

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.cancelReviewScreen = true;
      this.clearReasonStatusTimers();
      this.clearSseReloadTimer();
    });
    // Changes made before this page opened never skip its first load.
    const openedAt = this.events.revision();
    effect(() => {
      const rev = this.events.revision();
      const tables = untracked(() => this.events.lastTables());
      if (rev > openedAt && tables.length > 0 && !tables.some((t) => REVIEWS_SSE_TABLES.has(t))) return;
      untracked(() => {
        if (rev === openedAt) {
          void this.loadBase();
          return;
        }
        if (this.screeningReview()) {
          this.pendingSseReloadAfterScreen = true;
          return;
        }
        this.clearSseReloadTimer();
        this.sseReloadTimer = setTimeout(() => {
          this.sseReloadTimer = null;
          void this.loadBase();
          const slug = this.activeSlug();
          if (slug) void this.loadDetail(slug);
        }, 250);
      });
    });

    // Reset state when switching review slugs
    effect(() => {
      const slug = this.activeSlug();
      ++this.detailLoadSeq;
      this.clearReasonStatusTimers();
      this.reasonDrafts.set({});
      this.reasonStatuses.set({});
      this.rowErrors.set({});
      this.collapsedAbstracts.set(new Set());
      this.expandedWhenHidden.set(new Set());
      this.selectedSourceCardId.set('');
      this.focusedSourceId.set('');
      this.focusedRowAnnouncement.set('');
      this.activeGridCellPos.set('0:0');
      this.previewCache.clear();
      this.refreshError.set('');
      this.confirmDeleteReview.set(false);
      this.pendingBatchConfirm.set(null);
      this.sfStatement = '';
      this.sfAnswerRqId = '';
      this.sfGradeLevel = '';
      this.sfGradeBasis = '';
      this.grid.set(null);
      this.rawSelectedCellKey.set(null);
      this.resetInspectorSubforms();
      this.configOpen.set(false);
      this.blindChecked.set(false);
      this.blindDiffs.set([]);
      this.blindHasData.set(false);
      this.blindComparedCount.set(0);
      this.extraBlindPayload.set(null);
      if (!slug) {
        this.loading.set(false);
        return;
      }
      untracked(() => void this.loadDetail(slug));
    });

    // Clear stale cell selection / inspector forms if Config removes the column or SSE removes the row
    effect(() => {
      const raw = this.rawSelectedCellKey();
      const g = this.grid();
      const resolved = this.selectedCell();
      if (raw && g && !resolved) {
        untracked(() => {
          this.rawSelectedCellKey.set(null);
          this.resetInspectorSubforms();
        });
      }
    });

    // Clear selectedSourceCardId if filters or scope hide the selected source
    effect(() => {
      const id = this.selectedSourceCardId();
      const visible = this.selectedSourceCard();
      const hasPapers = this.papers().length > 0;
      if (id && hasPapers && !visible) {
        untracked(() => this.selectedSourceCardId.set(''));
      }
    });

    // Keep Step 3 sfAnswerRqId stable when SSE adds a matching workspace rq- item
    effect(() => {
      const opts = this.synthRqOptions();
      if (!this.sfAnswerRqId.startsWith('review-q:')) return;
      const idx = Number(this.sfAnswerRqId.slice('review-q:'.length));
      if (!Number.isInteger(idx)) return;
      const matched = opts.reviewOptions.find((o) => o.reviewIndex === idx);
      if (matched?.existingId && matched.value !== this.sfAnswerRqId) {
        this.sfAnswerRqId = matched.value;
      }
    });

    // Sync active step and selected cell from URL query params (U6-14)
    effect(() => {
      const slug = this.activeSlug();
      const qpm = this.queryParamMap();
      if (!slug || !qpm) return;
      const desiredStep = parseStepParam(qpm.get('step'));
      if (untracked(() => this.step()) !== desiredStep) {
        this.step.set(desiredStep);
      }
      const cellParam = (qpm.get('cell') ?? '').trim();
      const g = this.grid();
      if (desiredStep === 'grid' && cellParam && g) {
        const sepIdx = cellParam.indexOf(':');
        if (sepIdx > 0) {
          const sid = cellParam.slice(0, sepIdx);
          const colKey = cellParam.slice(sepIdx + 1);
          const cur = untracked(() => this.selectedCell());
          if (!cur || cur.sourceId !== sid || cur.colKey !== colKey) {
            const row = this.gridRows(g).find((r) => String(r['source_id']) === sid);
            const col = this.gridColumns(g).find((c) => String(c['key']) === colKey);
            if (row && col) {
              this.setSelectedCellInternal(row, col);
            }
          }
        }
      } else if (!cellParam && untracked(() => this.rawSelectedCellKey())) {
        this.rawSelectedCellKey.set(null);
        this.resetInspectorSubforms();
      }
    });
  }

  async loadBase(): Promise<void> {
    const seq = ++this.baseLoadSeq;
    try {
      const [r, p, prop, items, cols] = await Promise.all([
        this.api.client.GET('/api/reviews', { params: { query: { kind: 'review' } } }),
        this.api.client.GET('/api/sources', { params: { query: { include_manuscripts: false } } }),
        this.api.client.GET('/api/proposals', { params: { query: { status: 'open', kind: 'inclusion' } } }),
        this.api.client.GET('/api/knowledge/items'),
        this.api.client.GET('/api/collections'),
      ]);
      if (seq !== this.baseLoadSeq) return;
      if (r.data) this.reviews.set(r.data as Record<string, unknown>[]);
      if (p.data) this.papers.set(p.data as Record<string, unknown>[]);
      if (prop.data) this.inclusionProposals.set(prop.data as Record<string, unknown>[]);
      if (items.data) this.vaultItems.set(items.data as Record<string, unknown>[]);
      if (cols.data) this.collections.set(cols.data as Record<string, unknown>[]);
    } catch {
      // Transient base refresh failure should not crash the page.
    }
  }

  private async loadDetail(ref: string): Promise<void> {
    const seq = ++this.detailLoadSeq;
    const hadLoaded = Boolean(untracked(() => this.grid()));
    if (!hadLoaded) this.loading.set(true);
    this.error.set('');
    try {
      const res = await this.api.client.GET('/api/reviews/{ref}/grid', { params: { path: { ref } } });
      const active = this.activeSlug();
      if (seq !== this.detailLoadSeq || !active) return;
      if (res.data) {
        const data = res.data as Record<string, unknown>;
        const revObj = (data['review'] as Record<string, unknown> | undefined) ?? {};
        const returnedSlug = String(revObj['slug'] ?? '');
        const returnedId = String(revObj['id'] ?? '');
        if ((returnedSlug || returnedId) && active !== returnedSlug && active !== returnedId) return;
        this.grid.set(data);
        this.refreshError.set('');
      } else if (res.error) {
        const msg = extractError(res.error, 'Failed to load review');
        const status = res.response?.status ?? 0;
        if (status === 404 || !this.grid()) {
          this.grid.set(null);
          this.error.set(msg);
        } else {
          // Keep currently loaded review visible on transient error (U6-15)
          this.refreshError.set(msg);
          this.toast.show(msg, 'error');
        }
      }
    } catch (e) {
      if (seq !== this.detailLoadSeq || !this.activeSlug()) return;
      const msg = e instanceof Error ? e.message : 'Failed to refresh review';
      if (!this.grid()) {
        this.error.set(msg);
      } else {
        this.refreshError.set(msg);
        this.toast.show(msg, 'error');
      }
    } finally {
      if (seq === this.detailLoadSeq) this.loading.set(false);
    }
  }

  retryLoadDetail(): void {
    const slug = this.activeSlug();
    if (slug) void this.loadDetail(slug);
  }

  toggleCreate(): void {
    this.createOpen.update((v) => !v);
    this.error.set('');
  }

  openReview(slug: string): void {
    this.step.set('scope');
    this.rawSelectedCellKey.set(null);
    this.resetInspectorSubforms();
    void this.router.navigate(['/reviews', slug], { queryParams: { step: '1' } });
  }

  backToList(): void {
    void this.router.navigate(['/reviews']);
  }

  setStep(next: ReviewStep): void {
    this.step.set(next);
    this.pendingBatchConfirm.set(null);
    const queryParams: Record<string, string | null> = { step: stepToParam(next) };
    if (next !== 'scope') {
      this.selectedSourceCardId.set('');
    }
    if (next !== 'grid') {
      this.rawSelectedCellKey.set(null);
      this.resetInspectorSubforms();
      queryParams['cell'] = null;
    }
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams,
      queryParamsHandling: 'merge',
    });
  }

  toggleNewScopeCollection(name: string): void {
    const clean = name.trim();
    if (!clean) return;
    this.newScopeCollections.update((list) =>
      list.includes(clean) ? list.filter((c) => c !== clean) : [...list, clean],
    );
  }

  toggleCfgScopeCollection(name: string): void {
    const clean = name.trim();
    if (!clean) return;
    this.cfgScopeCollections.update((list) =>
      list.includes(clean) ? list.filter((c) => c !== clean) : [...list, clean],
    );
  }

  async createReview(): Promise<void> {
    const title = this.newTitle.trim();
    const slug = this.slugify(this.newSlug.trim() || title) || 'review';
    if (!title || !slug) return;
    this.saving.set(true);
    this.error.set('');
    try {
      const questions = parseReviewQuestions(this.newRqsText);
      const baseCols = [...PRESET_COLUMNS[this.newPreset]];
      const rqLabelMap = this.rqLabelById();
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
      const res = await this.api.client.POST('/api/reviews', {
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
        this.error.set(msg);
        this.toast.show(msg, 'error');
        return;
      }
      const created = res.data as Record<string, unknown>;
      const createdSlug = String(created['slug'] || slug);
      this.newTitle = '';
      this.newSlug = '';
      this.newRqsText = '';
      this.newPreset = 'picots';
      this.newAppraisal = false;
      this.newScopeCollections.set([]);
      this.createOpen.set(false);
      this.toast.show('Literature review created', 'success');
      await this.loadBase();
      this.openReview(createdSlug);
    } catch (e) {
      const msg = extractError(e, 'Create review failed');
      this.error.set(msg);
      this.toast.show(msg, 'error');
    } finally {
      this.saving.set(false);
    }
  }

  toggleConfig(g: Record<string, unknown>): void {
    if (!this.configOpen()) {
      this.cfgTitle = this.reviewTitle(g);
      const rawQuestions = this.reviewQuestions(g);
      const rqMap = this.rqLabelById();
      this.cfgResolvedRqIdByLine = new Map<string, string>();
      const displayQuestions = rawQuestions.map((q) => {
        const resolved = resolveQuestionLabel(q, rqMap);
        if (resolved !== q) {
          this.cfgResolvedRqIdByLine.set(normalizeQuestionText(resolved), q);
        }
        return resolved;
      });
      this.cfgQuestionsText = displayQuestions.join('\n');
      this.cfgPrevQuestions = [...displayQuestions];
      this.cfgIncludeText = this.criteriaList(g, 'include').join('\n');
      this.cfgExcludeText = this.criteriaList(g, 'exclude').join('\n');
      this.cfgAppraisal = Boolean((g['review'] as Record<string, unknown>)?.['appraisal']);
      this.cfgScopeCollections.set(extractReviewScopeCollections(g));
      const cols = this.gridColumns(g).map((c) => ({
        key: String(c['key'] ?? ''),
        label: String(c['label'] || c['key'] || ''),
        kind: String(c['kind'] || 'finding'),
      }));
      this.cfgColumns.set(cols);
      const colKeySet = new Set(cols.map((c) => c.key));
      this.cfgRemovedColKeys = new Set<string>();
      for (let idx = 0; idx < displayQuestions.length; idx++) {
        const rqKey = `rq_${idx + 1}`;
        if (!colKeySet.has(rqKey)) {
          this.cfgRemovedColKeys.add(rqKey);
        }
      }
    }
    this.configOpen.update((v) => !v);
  }

  onCfgQuestionsChanged(raw: string, g: Record<string, unknown>): void {
    const newQs = parseReviewQuestions(raw);
    const counts = this.allColumnDataCounts(g);
    this.cfgColumns.update((cols) =>
      syncColumnsWithQuestions(cols, newQs, counts, {
        previousQuestions: this.cfgPrevQuestions,
        removedKeys: this.cfgRemovedColKeys,
        rqLabelById: this.rqLabelById(),
      }),
    );
    this.cfgPrevQuestions = newQs;
  }

  updateCfgColLabel(index: number, label: string): void {
    this.cfgColumns.update((cols) => cols.map((c, idx) => (idx === index ? { ...c, label } : c)));
  }

  confirmRemoveCfgCol(key: string): void {
    this.cfgColumns.update((cols) => cols.filter((c) => c.key !== key));
    if (/^rq_\d+$/.test(key)) {
      this.cfgRemovedColKeys.add(key);
    }
  }

  onAddCfgCol(ev: AddReviewColumnEvent): void {
    if (ev.kind === 'profile') {
      const opt = PROFILE_FIELD_OPTIONS.find((f) => f.key === ev.profileKey);
      if (!opt || this.cfgColumns().some((c) => c.key === opt.key)) return;
      this.cfgColumns.update((cols) => [...cols, { key: opt.key, label: opt.label, kind: 'profile' }]);
      return;
    }
    const label = ev.label.trim();
    if (!label) return;
    const baseKey = slugify(label, 28).replace(/-/g, '_') || 'col';
    const existingKeys = new Set(this.cfgColumns().map((c) => c.key));
    let key = baseKey;
    let n = 2;
    while (existingKeys.has(key)) {
      key = `${baseKey}_${n++}`;
    }
    this.cfgRemovedColKeys.delete(key);
    this.cfgColumns.update((cols) => [...cols, { key, label, kind: 'finding' }]);
  }

  columnDataCount(g: Record<string, unknown>, colKey: string): number {
    let count = 0;
    for (const row of this.gridRows(g)) {
      const cells = (row['cells'] as Record<string, unknown> | undefined) ?? {};
      const val = cells[colKey];
      if (Array.isArray(val)) count += val.length;
      else if (val && typeof val === 'object') count += 1;
    }
    return count;
  }

  private allColumnDataCounts(g: Record<string, unknown>): Record<string, number> {
    const out: Record<string, number> = {};
    for (const col of this.cfgColumns()) {
      out[col.key] = this.columnDataCount(g, col.key);
    }
    return out;
  }

  async saveConfig(reviewId: string): Promise<void> {
    if (!this.cfgTitle.trim()) return;
    this.saving.set(true);
    this.error.set('');
    try {
      const parsedQuestions = parseReviewQuestions(this.cfgQuestionsText);
      const questions = parsedQuestions.map((line) => {
        const origId = this.cfgResolvedRqIdByLine.get(normalizeQuestionText(line));
        return origId ?? line;
      });
      const inc = this.cfgIncludeText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      const exc = this.cfgExcludeText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      const g = this.grid();
      const columns: Record<string, unknown>[] = this.cfgColumns().map((c) => ({
        key: c.key,
        label: c.label.trim() || c.key,
        kind: c.kind || 'finding',
      }));
      const res = await this.api.client.PATCH('/api/reviews/{ref}', {
        params: { path: { ref: reviewId } },
        body: {
          title: this.cfgTitle.trim(),
          questions,
          columns,
          criteria: { include: inc, exclude: exc },
          appraisal: this.cfgAppraisal,
          scope: mergeScopeCollections(g ? this.reviewScope(g) : {}, this.cfgScopeCollections()),
        },
      });
      if (res.error) {
        const msg = extractError(res.error, 'Update review failed');
        this.error.set(msg);
        this.toast.show(msg, 'error');
        return;
      }
      this.configOpen.set(false);
      this.toast.show('Review configuration saved', 'success');
      await Promise.all([this.loadDetail(reviewId), this.loadBase()]);
    } catch (e) {
      const msg = extractError(e, 'Update review failed');
      this.error.set(msg);
      this.toast.show(msg, 'error');
    } finally {
      this.saving.set(false);
    }
  }

  async deleteReview(reviewId: string): Promise<void> {
    if (this.mutating()) return;
    if (this.screeningReviewId() === reviewId) {
      this.stopReviewScreen();
    }
    this.mutating.set(true);
    try {
      await this.api.rawRequest('DELETE', `/api/reviews/${encodeURIComponent(reviewId)}`);
      ++this.detailLoadSeq;
      this.confirmDeleteReview.set(false);
      this.grid.set(null);
      this.rawSelectedCellKey.set(null);
      this.resetInspectorSubforms();
      await this.loadBase();
      this.toast.show('Review deleted', 'info');
      void this.router.navigate(['/reviews']);
    } catch (e) {
      this.toast.show(e instanceof Error ? e.message : 'Failed to delete review', 'error');
    } finally {
      this.mutating.set(false);
    }
  }

  inclusionsCount(g: Record<string, unknown>): number {
    return ((g['inclusions'] as unknown[] | undefined) ?? []).length;
  }

  async toggleReviewScopeCollection(g: Record<string, unknown>, name: string): Promise<void> {
    const clean = name.trim();
    if (!clean) return;
    const current = extractReviewScopeCollections(g);
    const next = current.includes(clean) ? current.filter((c) => c !== clean) : [...current, clean];
    await this.setReviewScopeCollections(g, next);
  }

  async setReviewScopeCollections(g: Record<string, unknown>, nextCollections: string[]): Promise<void> {
    const revId = this.reviewId(g);
    if (!revId || this.mutating()) return;
    const nextScope = mergeScopeCollections(this.reviewScope(g), nextCollections);
    this.mutating.set(true);
    try {
      const res = await this.api.client.PATCH('/api/reviews/{ref}', {
        params: { path: { ref: revId } },
        body: { scope: nextScope },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Failed to update collection scope'), 'error');
        return;
      }
      this.grid.update((cur) => {
        if (!cur) return cur;
        const curRev = (cur['review'] as Record<string, unknown> | undefined) ?? {};
        const returned = res.data && typeof res.data === 'object' ? (res.data as Record<string, unknown>) : null;
        const mergedRev = returned && returned['id'] ? returned : { ...curRev, scope: nextScope };
        return { ...cur, review: mergedRev };
      });
      if (this.activeSlug()) {
        await Promise.all([this.loadDetail(revId), this.loadBase()]);
      }
    } catch (e) {
      this.toast.show(extractError(e, 'Failed to update collection scope'), 'error');
    } finally {
      this.mutating.set(false);
    }
  }

  // --- Step 1: Screening ---
  toggleUndecidedOnly(): void {
    this.undecidedOnly.update((v) => !v);
    if (this.undecidedOnly()) {
      const sf = this.screenStatusFilter();
      if (sf === 'included' || sf === 'excluded') this.screenStatusFilter.set('all');
    }
  }

  toggleStatusFilter(target: ScreenStatusFilter): void {
    if (this.screenStatusFilter() === target) {
      this.screenStatusFilter.set('all');
    } else {
      this.screenStatusFilter.set(target);
      if (target === 'included' || target === 'excluded') this.undecidedOnly.set(false);
    }
  }

  clearScreeningFilters(): void {
    this.screenFilter.set('');
    this.undecidedOnly.set(false);
    this.screenStatusFilter.set('all');
  }

  toggleShowAbstracts(): void {
    this.showAbstracts.update((v) => !v);
    this.collapsedAbstracts.set(new Set());
    this.expandedWhenHidden.set(new Set());
  }

  toggleSourceCard(sourceId: string): void {
    this.focusedSourceId.set(sourceId);
    this.selectedSourceCardId.update((cur) => (cur === sourceId ? '' : sourceId));
  }

  closeSourceCard(): void {
    this.selectedSourceCardId.set('');
  }

  candidateAbstractText(sourceId: string): string {
    const g = this.grid();
    const map = (g?.['abstracts'] as Record<string, { text?: string; is_abstract?: boolean }> | undefined) ?? {};
    return String(map[sourceId]?.text ?? '').trim();
  }

  candidateAbstractPreview(sourceId: string, reason: string): AbstractPreview {
    const abs = this.candidateAbstractText(sourceId);
    const cached = this.previewCache.get(sourceId);
    if (cached && cached.abs === abs && cached.reason === reason) {
      return cached.preview;
    }
    const preview = buildAbstractPreview(abs, reason);
    this.previewCache.set(sourceId, { abs, reason, preview });
    return preview;
  }

  isAbstractVisible(sourceId: string): boolean {
    if (this.showAbstracts()) {
      return !this.collapsedAbstracts().has(sourceId);
    }
    return this.expandedWhenHidden().has(sourceId);
  }

  toggleAbstractVisible(sourceId: string): void {
    if (this.showAbstracts()) {
      this.collapsedAbstracts.update((prev) => {
        const next = new Set(prev);
        if (next.has(sourceId)) next.delete(sourceId);
        else next.add(sourceId);
        return next;
      });
    } else {
      this.expandedWhenHidden.update((prev) => {
        const next = new Set(prev);
        if (next.has(sourceId)) next.delete(sourceId);
        else next.add(sourceId);
        return next;
      });
    }
  }

  stopReviewScreen(): void {
    this.cancelReviewScreen = true;
  }

  async screenReviewAbstracts(g: Record<string, unknown>, candidateIdsSnapshot?: readonly string[]): Promise<void> {
    const revId = this.reviewId(g);
    const revSlug = this.reviewSlug(g);
    const candidates = candidateIdsSnapshot
      ? [...candidateIdsSnapshot]
      : this.screenableCandidates().map((s) => String(s['id']));
    if (!revId || candidates.length === 0 || this.screeningReview()) return;
    this.screeningReview.set(true);
    this.screeningReviewId.set(revId);
    this.cancelReviewScreen = false;
    this.pendingSseReloadAfterScreen = false;
    let totalIncluded = 0;
    let totalExcluded = 0;
    let attempted = 0;
    let failed = 0;
    let abortedNotFound = false;
    let firstErr = '';
    try {
      for (let i = 0; i < candidates.length; i++) {
        if (this.cancelReviewScreen) break;
        this.screenProgress.set({
          current: i + 1,
          total: candidates.length,
          included: totalIncluded,
          excluded: totalExcluded,
        });
        attempted += 1;
        try {
          const res = await this.api.client.POST('/api/reviews/{ref}/screen-sources', {
            params: { path: { ref: revId } },
            body: { source_ids: [candidates[i]] },
          });
          if (res.error || !res.data) {
            failed += 1;
            if (!firstErr) firstErr = extractError(res.error, 'Screening failed');
            if (res.response?.status === 404) {
              abortedNotFound = true;
              break;
            }
            continue;
          }
          const d = res.data as Record<string, unknown>;
          totalIncluded += Number(d['included'] ?? 0);
          totalExcluded += Number(d['excluded'] ?? 0);
          this.screenProgress.set({
            current: i + 1,
            total: candidates.length,
            included: totalIncluded,
            excluded: totalExcluded,
          });
        } catch (err) {
          failed += 1;
          if (!firstErr) firstErr = extractError(err, 'Screening failed');
        }
      }
      const needsReload = totalIncluded + totalExcluded > 0 || this.pendingSseReloadAfterScreen;
      this.pendingSseReloadAfterScreen = false;
      if (needsReload) {
        const active = this.activeSlug();
        const curGrid = this.grid();
        const stillOnReview =
          (curGrid !== null && this.reviewId(curGrid) === revId) ||
          (Boolean(active) && (active === revSlug || active === revId));
        if (stillOnReview) {
          await Promise.all([this.loadDetail(revId), this.loadBase()]);
        } else {
          await this.loadBase();
        }
      }
      const stopped = this.cancelReviewScreen && attempted < candidates.length;
      const stoppedNote = stopped ? ` (stopped after ${attempted} of ${candidates.length})` : '';
      const failNote = failed > 0 ? ` (${failed} failed)` : '';
      if (abortedNotFound && totalIncluded + totalExcluded === 0) {
        this.toast.show(firstErr || 'Review no longer exists', 'error');
      } else if (failed > 0 && totalIncluded + totalExcluded === 0) {
        this.toast.show(`${firstErr || 'Screening failed'}${stoppedNote}`, 'error');
      } else if (totalIncluded + totalExcluded > 0) {
        this.toast.show(
          `Screened ${totalIncluded + totalExcluded} source(s): ${totalIncluded} proposed include, ${totalExcluded} proposed exclude${stoppedNote}${failNote}`,
          failed > 0 ? 'info' : 'success',
        );
      } else {
        this.toast.show(`No undecided sources screened${stoppedNote}`, 'info');
      }
    } finally {
      this.screeningReview.set(false);
      this.screeningReviewId.set('');
      this.screenProgress.set(null);
      this.cancelReviewScreen = false;
      this.pendingSseReloadAfterScreen = false;
    }
  }

  candidateStatus(sourceId: string, sourceSlug: string): ScreeningStatus {
    const inc = this.inclusionsBySource().get(sourceId);
    const prop = this.proposalsBySource().get(sourceId) ?? this.proposalsBySource().get(sourceSlug);
    const propId = prop ? String(prop['id'] ?? '') : '';
    const propAfter = (prop?.['after'] as Record<string, unknown> | undefined) ?? {};
    const propDec = String(propAfter['decision'] ?? '');
    const propReason = String(propAfter['reason'] ?? '');

    if (inc && String(inc['owner']) === 'human') {
      const dec = String(inc['decision'] ?? 'maybe');
      const reason = String(inc['reason'] ?? '');
      if (dec === 'include') return { decision: dec, owner: 'human', reason, label: 'Included', cssClass: 'included', proposalId: propId };
      if (dec === 'exclude') return { decision: dec, owner: 'human', reason, label: 'Excluded', cssClass: 'excluded', proposalId: propId };
      if (prop) {
        return {
          decision: propDec || 'maybe',
          owner: 'agent',
          reason: propReason || reason,
          label: propDec ? `Proposed: ${propDec}` : 'Proposed',
          cssClass: 'proposed',
          proposalId: propId,
        };
      }
      return { decision: 'maybe', owner: 'human', reason, label: 'Undecided', cssClass: 'undecided', proposalId: propId };
    }

    if (prop) {
      return {
        decision: propDec || 'maybe',
        owner: 'agent',
        reason: propReason,
        label: propDec ? `Proposed: ${propDec}` : 'Proposed',
        cssClass: 'proposed',
        proposalId: propId,
      };
    }

    if (inc && String(inc['owner']) !== 'human') {
      const dec = String(inc['decision'] ?? '');
      return {
        decision: dec,
        owner: String(inc['owner'] ?? 'agent'),
        reason: String(inc['reason'] ?? ''),
        label: dec ? `Proposed: ${dec}` : 'Proposed',
        cssClass: 'proposed',
        proposalId: propId,
      };
    }

    return { decision: '', owner: '', reason: '', label: 'Undecided', cssClass: 'undecided', proposalId: '' };
  }

  setReasonDraft(sourceId: string, value: string): void {
    this.reasonDrafts.update((m) => ({ ...m, [sourceId]: value }));
  }

  isSourceBusy(sourceId: string): boolean {
    return Boolean(this.busySources()[sourceId]);
  }

  private setSourceBusy(sourceId: string, busy: boolean): void {
    this.busySources.update((m) => {
      const next = { ...m };
      if (busy) next[sourceId] = true;
      else delete next[sourceId];
      return next;
    });
  }

  private setRowError(sourceId: string, msg: string): void {
    this.rowErrors.update((m) => ({ ...m, [sourceId]: msg }));
  }

  clearRowError(sourceId: string): void {
    this.rowErrors.update((m) => {
      if (!(sourceId in m)) return m;
      const next = { ...m };
      delete next[sourceId];
      return next;
    });
  }

  private markReasonSaved(sourceId: string): void {
    const prev = this.reasonStatusTimers.get(sourceId);
    if (prev) clearTimeout(prev);
    this.reasonStatuses.update((m) => ({ ...m, [sourceId]: 'saved' }));
    const timer = setTimeout(() => {
      this.reasonStatuses.update((m) => {
        if (m[sourceId] !== 'saved') return m;
        const next = { ...m };
        delete next[sourceId];
        return next;
      });
      this.reasonStatusTimers.delete(sourceId);
    }, 2200);
    this.reasonStatusTimers.set(sourceId, timer);
  }

  /** Save typed screening reason on Enter/blur when row already has a human decision (U6-3). */
  async saveReasonIfChanged(
    reviewId: string,
    sourceId: string,
    _sourceSlug: string,
    st: ScreeningStatus,
  ): Promise<void> {
    if (st.owner !== 'human' || (st.decision !== 'include' && st.decision !== 'exclude')) return;
    const drafts = this.reasonDrafts();
    if (!Object.prototype.hasOwnProperty.call(drafts, sourceId)) return;
    const nextReason = drafts[sourceId].trim();
    if (nextReason === st.reason.trim()) return;
    if (this.isSourceBusy(sourceId)) return;

    this.setSourceBusy(sourceId, true);
    this.clearRowError(sourceId);
    this.reasonStatuses.update((m) => ({ ...m, [sourceId]: 'saving' }));
    try {
      const res = await this.api.client.POST('/api/reviews/{ref}/inclusion', {
        params: { path: { ref: reviewId } },
        body: { source_id: sourceId, decision: st.decision as 'include' | 'exclude', reason: nextReason },
      });
      if (res.error) {
        const msg = extractError(res.error, 'Failed to save reason');
        this.setRowError(sourceId, msg);
        this.toast.show(msg, 'error');
        this.reasonStatuses.update((m) => {
          const next = { ...m };
          delete next[sourceId];
          return next;
        });
        return;
      }
      this.reasonDrafts.update((m) => {
        const next = { ...m };
        delete next[sourceId];
        return next;
      });
      this.markReasonSaved(sourceId);
      await this.loadDetail(reviewId);
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Failed to save reason';
      this.setRowError(sourceId, msg);
      this.toast.show(msg, 'error');
      this.reasonStatuses.update((m) => {
        const next = { ...m };
        delete next[sourceId];
        return next;
      });
    } finally {
      this.setSourceBusy(sourceId, false);
    }
  }

  async decideSource(
    reviewId: string,
    sourceId: string,
    sourceSlug: string,
    decision: 'include' | 'exclude' | 'maybe',
    proposalId: string,
  ): Promise<void> {
    if (this.isSourceBusy(sourceId)) return;
    this.setSourceBusy(sourceId, true);
    this.clearRowError(sourceId);
    this.error.set('');
    try {
      const st = this.candidateStatus(sourceId, sourceSlug);
      const effectiveStatus: ScreeningStatus = { ...st, proposalId: proposalId || st.proposalId };
      const reason = resolveScreeningReason(this.reasonDrafts(), sourceId, decision, effectiveStatus);
      const plan = planScreeningAction(decision, effectiveStatus, reason);

      if (plan.mode === 'accept_proposal' && effectiveStatus.proposalId) {
        const acc = await this.api.client.POST('/api/proposals/{proposal_id}/accept', {
          params: { path: { proposal_id: effectiveStatus.proposalId } },
          body: {},
        });
        if (acc.error) {
          const msg = extractError(acc.error, 'Failed to accept screening proposal');
          this.setRowError(sourceId, msg);
          this.toast.show(msg, 'error');
          return;
        }
        if (plan.updateReasonAfterAccept) {
          const upd = await this.api.client.POST('/api/reviews/{ref}/inclusion', {
            params: { path: { ref: reviewId } },
            body: { source_id: sourceId, decision, reason },
          });
          if (upd.error) {
            const msg = extractError(upd.error, 'Decision accepted, but failed to update reason');
            this.setRowError(sourceId, msg);
            this.toast.show(msg, 'error');
            return;
          }
        }
      } else {
        const res = await this.api.client.POST('/api/reviews/{ref}/inclusion', {
          params: { path: { ref: reviewId } },
          body: { source_id: sourceId, decision, reason },
        });
        if (res.error) {
          const msg = extractError(res.error, 'Failed to save screening decision');
          this.setRowError(sourceId, msg);
          this.toast.show(msg, 'error');
          return;
        }
        if (plan.dismissProposal && effectiveStatus.proposalId) {
          const dis = await this.api.client.POST('/api/proposals/{proposal_id}/dismiss', {
            params: { path: { proposal_id: effectiveStatus.proposalId } },
          });
          if (dis.error) {
            const msg = extractError(dis.error, 'Decision saved, but failed to dismiss AI proposal');
            this.setRowError(sourceId, msg);
            this.toast.show(msg, 'error');
            await Promise.all([this.loadDetail(reviewId), this.loadBase()]);
            return;
          }
        }
      }

      this.reasonDrafts.update((m) => {
        const next = { ...m };
        delete next[sourceId];
        return next;
      });
      const label = decision === 'include' ? 'Included' : decision === 'exclude' ? 'Excluded' : 'Cleared';
      this.toast.show(`Screening saved: ${label}`, 'success');
      await Promise.all([this.loadDetail(reviewId), this.loadBase()]);

      // After Exclude without a reason, focus that row's reason textarea (U6-3)
      if (decision === 'exclude' && !reason) {
        setTimeout(() => {
          const inp = this.el.nativeElement.querySelector<HTMLTextAreaElement>(
            `textarea[data-reason-src="${CSS.escape(sourceId)}"]`,
          );
          inp?.focus();
        }, 0);
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Failed to save screening decision';
      this.setRowError(sourceId, msg);
      this.toast.show(msg, 'error');
    } finally {
      this.setSourceBusy(sourceId, false);
    }
  }

  private cancelActiveInspectorSubform(): boolean {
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

  // --- Keyboard shortcuts in Step 1 (U6-17) & Escape in Step 2 (U6-27) ---
  @HostListener('document:keydown', ['$event'])
  onDocumentKeydown(ev: KeyboardEvent): void {
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (this.cite.state()) return;
    if (this.pendingBatchConfirm()) {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        this.cancelBatchConfirm();
      }
      return;
    }
    if (typeof document !== 'undefined' && document.querySelector('[role="dialog"][aria-modal="true"]')) return;

    const target = ev.target as HTMLElement | null;
    const tag = target?.tagName?.toLowerCase() ?? '';
    const isTyping = tag === 'input' || tag === 'textarea' || tag === 'select' || Boolean(target?.isContentEditable);

    if (ev.key === 'Escape' && this.step() === 'scope' && this.selectedSourceCard() && !isTyping) {
      ev.preventDefault();
      this.closeSourceCard();
      return;
    }

    if (ev.key === 'Escape' && this.step() === 'grid' && this.selectedCell()) {
      if (this.cancelActiveInspectorSubform()) {
        ev.preventDefault();
        return;
      }
      if (!isTyping) {
        ev.preventDefault();
        this.closeCellInspector();
        return;
      }
    }

    if (isTyping || !this.activeSlug() || this.step() !== 'scope' || this.configOpen()) return;
    const g = this.grid();
    if (!g) return;
    const candidates = this.filteredCandidates();
    if (candidates.length === 0) return;

    const key = ev.key.toLowerCase();
    if (key === 'j' || key === 'k') {
      ev.preventDefault();
      const curIdx = candidates.findIndex((c) => String(c['id']) === this.focusedSourceId());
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
      const st = this.candidateStatus(nextId, nextSlug);
      this.focusedSourceId.set(nextId);
      this.focusedRowAnnouncement.set(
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
      const cur =
        candidates.find((c) => String(c['id']) === this.focusedSourceId()) ?? candidates[0];
      if (!cur) return;
      const sid = String(cur['id']);
      const sslug = String(cur['slug']);
      this.focusedSourceId.set(sid);
      const st = this.candidateStatus(sid, sslug);
      const dec: 'include' | 'exclude' | 'maybe' = key === 'i' ? 'include' : key === 'e' ? 'exclude' : 'maybe';
      void this.decideSource(this.reviewId(g), sid, sslug, dec, st.proposalId);
    }
  }

  // --- Step 2: Grid & Cell Inspector ---
  private setSelectedCellInternal(row: Record<string, unknown>, col: Record<string, unknown>, rIdx?: number, cIdx?: number): void {
    this.resetInspectorSubforms();
    this.rawSelectedCellKey.set({
      sourceId: String(row['source_id']),
      colKey: String(col['key']),
    });
    if (rIdx !== undefined && cIdx !== undefined) {
      this.activeGridCellPos.set(`${rIdx}:${cIdx}`);
    }
  }

  selectCell(row: Record<string, unknown>, col: Record<string, unknown>, rIdx?: number, cIdx?: number): void {
    this.setSelectedCellInternal(row, col, rIdx, cIdx);
    const cellVal = `${String(row['source_id'])}:${String(col['key'])}`;
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { step: '2', cell: cellVal },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
    // Only scroll drawer into view on narrow viewports where it is not sticky (FE-M4 / U6-5)
    setTimeout(() => {
      const drawer = this.el.nativeElement.querySelector<HTMLElement>('aside.inspector-drawer');
      if (!drawer) return;
      const pos = typeof window !== 'undefined' ? window.getComputedStyle(drawer).position : '';
      if (pos !== 'sticky') {
        drawer.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }
    }, 0);
  }

  openCellByIds(g: Record<string, unknown>, sourceId: string, colKey: string): void {
    const rows = this.gridRows(g);
    const cols = this.gridColumns(g);
    const rIdx = rows.findIndex((r) => String(r['source_id']) === sourceId);
    const cIdx = cols.findIndex((c) => String(c['key']) === colKey);
    if (rIdx >= 0 && cIdx >= 0) {
      this.selectCell(rows[rIdx], cols[cIdx], rIdx, cIdx);
    }
  }

  onGridCellKeydown(
    ev: KeyboardEvent,
    g: Record<string, unknown>,
    rIdx: number,
    cIdx: number,
    row: Record<string, unknown>,
    col: Record<string, unknown>,
  ): void {
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      this.selectCell(row, col, rIdx, cIdx);
      return;
    }
    const maxR = this.gridRows(g).length - 1;
    const maxC = this.gridColumns(g).length - 1;
    let nr = rIdx;
    let nc = cIdx;
    if (ev.key === 'ArrowRight') nc = Math.min(maxC, cIdx + 1);
    else if (ev.key === 'ArrowLeft') nc = Math.max(0, cIdx - 1);
    else if (ev.key === 'ArrowDown') nr = Math.min(maxR, rIdx + 1);
    else if (ev.key === 'ArrowUp') nr = Math.max(0, rIdx - 1);
    else return;

    ev.preventDefault();
    this.activeGridCellPos.set(`${nr}:${nc}`);
    const target = this.el.nativeElement.querySelector<HTMLElement>(`td[data-cell-pos="${nr}:${nc}"]`);
    target?.focus();
  }

  closeCellInspector(): void {
    this.rawSelectedCellKey.set(null);
    this.resetInspectorSubforms();
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { cell: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  activeProfileCell(g: Record<string, unknown>, sc: SelectedCell): Record<string, unknown> | null {
    const row = g === this.grid()
      ? this.gridRowsById().get(sc.sourceId)
      : this.gridRows(g).find((r) => String(r['source_id']) === sc.sourceId);
    const cells = (row?.['cells'] as Record<string, unknown> | undefined) ?? {};
    const val = cells[sc.colKey];
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      return val as Record<string, unknown>;
    }
    return null;
  }

  activeFindingCells(g: Record<string, unknown>, sc: SelectedCell): Record<string, unknown>[] {
    const row = g === this.grid()
      ? this.gridRowsById().get(sc.sourceId)
      : this.gridRows(g).find((r) => String(r['source_id']) === sc.sourceId);
    const cells = (row?.['cells'] as Record<string, unknown> | undefined) ?? {};
    const val = cells[sc.colKey];
    return Array.isArray(val) ? (val as Record<string, unknown>[]) : [];
  }

  activeBlindCell(g: Record<string, unknown>, sc: SelectedCell): BlindCellInfo | null {
    const blindInfo = g === this.grid() ? this.blindDataMemo() : extractBlindData(g, this.extraBlindPayload());
    const srcEntry = blindInfo.bySource.get(sc.sourceId);
    const colEntry = srcEntry?.cells[sc.colKey];
    const diff = this.blindDiffs().find((d) => d.source_id === sc.sourceId && d.column === sc.colKey);
    const value = colEntry?.value || diff?.blind_value || '';
    const fallbackStance = sc.colKind === 'profile' ? '' : (srcEntry?.stance || '');
    const stance = colEntry?.stance || diff?.blind || fallbackStance;
    const quote = colEntry?.quote || diff?.blind_quote || '';
    if (!value && !stance && !quote) return null;
    return { value, stance, quote };
  }

  // --- Inline editing & manual cell entry (U6-8) ---
  startEditProfileCell(pcell: Record<string, unknown> | null): void {
    this.profileEditValue = pcell?.['value'] ? String(pcell['value']) : '';
    this.editingProfileCell.set(true);
    this.rejectTarget.set('');
  }

  async saveProfileCellEdit(sc: SelectedCell, pcell: Record<string, unknown> | null): Promise<void> {
    const value = this.profileEditValue.trim();
    if (!value || this.mutating()) return;
    this.mutating.set(true);
    try {
      const res = await this.api.client.PUT('/api/sources/{ref}/profile/{field}', {
        params: { path: { ref: sc.sourceId, field: sc.colKey } },
        body: { value, quote_id: pcell?.['quote_id'] ? String(pcell['quote_id']) : null },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Failed to save profile value'), 'error');
        return;
      }
      this.editingProfileCell.set(false);
      this.toast.show('Profile value saved', 'success');
      const g = this.grid();
      if (g) await this.loadDetail(this.reviewId(g));
    } catch (e) {
      this.toast.show(extractError(e, 'Failed to save profile value'), 'error');
    } finally {
      this.mutating.set(false);
    }
  }

  startEditFinding(f: Record<string, unknown>): void {
    this.editingFindingId.set(String(f['id']));
    this.editFindingStatement = String(f['statement'] ?? '');
    this.editFindingStance = f['stance'] ? String(f['stance']) : '';
    this.rejectTarget.set('');
  }

  async saveFindingEdit(itemId: string): Promise<void> {
    const statement = this.editFindingStatement.trim();
    if (!statement || this.mutating()) return;
    this.mutating.set(true);
    try {
      const stanceVal = this.editFindingStance as 'supports' | 'contests' | 'mixed' | '';
      const res = await this.api.client.PATCH('/api/knowledge/items/{item_id}', {
        params: { path: { item_id: itemId } },
        body: {
          statement,
          stance: stanceVal || null,
        },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Failed to update finding'), 'error');
        return;
      }
      this.editingFindingId.set('');
      this.toast.show('Finding updated', 'success');
      const g = this.grid();
      if (g) await this.loadDetail(this.reviewId(g));
    } catch (e) {
      this.toast.show(extractError(e, 'Failed to update finding'), 'error');
    } finally {
      this.mutating.set(false);
    }
  }

  openFindingInCheck(itemId: string): void {
    void this.check.open([itemId]);
  }

  async openAddFindingForm(sc: SelectedCell): Promise<void> {
    const seq = ++this.addFindingQuotesSeq;
    const targetSourceId = sc.sourceId;
    this.addFindingStatement = '';
    this.addFindingStance = '';
    this.addFindingQuoteId = '';
    this.addFindingQuoteText = '';
    this.cellSourceQuotes.set([]);
    this.addingFindingOpen.set(true);
    try {
      const res = await this.api.client.GET('/api/quotes', {
        params: { query: { source_id: targetSourceId } },
      });
      if (seq !== this.addFindingQuotesSeq) return;
      const cur = this.selectedCell();
      if (!this.addingFindingOpen() || (cur && cur.sourceId !== targetSourceId)) return;
      if (res.error) {
        this.cellSourceQuotes.set([]);
        this.toast.show(extractError(res.error, 'Failed to load source quotes'), 'error');
        return;
      }
      if (res.data) {
        const quotes = res.data as Record<string, unknown>[];
        this.cellSourceQuotes.set(quotes);
        if (quotes.length === 1) this.addFindingQuoteId = String(quotes[0]['id']);
      } else {
        this.cellSourceQuotes.set([]);
      }
    } catch (e) {
      if (seq === this.addFindingQuotesSeq) {
        this.cellSourceQuotes.set([]);
        this.toast.show(extractError(e, 'Failed to load source quotes'), 'error');
      }
    }
  }

  async submitAddFinding(reviewId: string, sc: SelectedCell): Promise<void> {
    const statement = this.addFindingStatement.trim();
    if (!statement || this.mutating()) return;
    this.mutating.set(true);
    try {
      let quoteId = this.addFindingQuoteId.trim();
      if (!quoteId) {
        const qText = this.addFindingQuoteText.trim();
        if (!qText) {
          this.toast.show('Select or paste a verbatim backing quote', 'error');
          return;
        }
        const qRes = await this.api.client.POST('/api/quotes', {
          body: {
            source_id: sc.sourceId,
            text: qText,
            verify_verbatim: true,
          },
        });
        if (qRes.error || !qRes.data) {
          this.toast.show(extractError(qRes.error, 'Could not verify verbatim quote in source'), 'error');
          return;
        }
        quoteId = String((qRes.data as Record<string, unknown>)['id'] ?? '');
      }
      const stanceVal = this.addFindingStance as 'supports' | 'contests' | 'mixed' | '';
      const res = await this.api.client.POST('/api/knowledge/items', {
        body: {
          kind: 'finding',
          statement,
          source_id: sc.sourceId,
          review_id: reviewId,
          review_col: sc.colKey,
          stance: stanceVal || null,
          quote_ids: [quoteId],
        },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Failed to add finding'), 'error');
        return;
      }
      this.addingFindingOpen.set(false);
      this.addFindingStatement = '';
      this.addFindingStance = '';
      this.addFindingQuoteId = '';
      this.addFindingQuoteText = '';
      this.toast.show('Finding added to cell', 'success');
      await this.loadDetail(reviewId);
    } catch (e) {
      this.toast.show(extractError(e, 'Failed to add finding'), 'error');
    } finally {
      this.mutating.set(false);
    }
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

  async deleteProfileCell(sourceId: string, field: string): Promise<void> {
    if (this.mutating()) return;
    this.mutating.set(true);
    try {
      const res = await this.api.client.DELETE('/api/sources/{ref}/profile/{field}', {
        params: { path: { ref: sourceId, field } },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Delete failed'), 'error');
        return;
      }
      this.cancelReject();
      this.confirmDeleteCellKey.set('');
      this.toast.show('Profile field deleted', 'info');
      const g = this.grid();
      if (g) await this.loadDetail(this.reviewId(g));
    } catch (e) {
      this.toast.show(extractError(e, 'Delete failed'), 'error');
    } finally {
      this.mutating.set(false);
    }
  }

  async deleteFindingCell(itemId: string): Promise<void> {
    if (this.mutating()) return;
    this.mutating.set(true);
    try {
      const res = await this.api.client.DELETE('/api/knowledge/items/{item_id}', {
        params: { path: { item_id: itemId } },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Delete failed'), 'error');
        return;
      }
      this.cancelReject();
      this.confirmDeleteCellKey.set('');
      this.toast.show('Finding deleted', 'info');
      const g = this.grid();
      if (g) await this.loadDetail(this.reviewId(g));
    } catch (e) {
      this.toast.show(extractError(e, 'Delete failed'), 'error');
    } finally {
      this.mutating.set(false);
    }
  }

  async approveProfileCell(sourceId: string, field: string): Promise<void> {
    if (this.mutating()) return;
    this.mutating.set(true);
    try {
      const res = await this.api.client.POST('/api/sources/{ref}/profile/{field}/check', {
        params: { path: { ref: sourceId, field } },
        body: { verdict: 'accept', note: '' },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Approve failed'), 'error');
        return;
      }
      this.toast.show('Cell approved', 'success');
      const g = this.grid();
      if (g) await this.loadDetail(this.reviewId(g));
    } catch (e) {
      this.toast.show(extractError(e, 'Approve failed'), 'error');
    } finally {
      this.mutating.set(false);
    }
  }

  async rejectProfileCell(sourceId: string, field: string): Promise<void> {
    const note = this.rejectNote.trim();
    if (!note || this.mutating()) return;
    this.mutating.set(true);
    try {
      const res = await this.api.client.POST('/api/sources/{ref}/profile/{field}/check', {
        params: { path: { ref: sourceId, field } },
        body: { verdict: 'reject', note },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Reject failed'), 'error');
        return;
      }
      this.cancelReject();
      this.toast.show('Cell rejected', 'info');
      const g = this.grid();
      if (g) await this.loadDetail(this.reviewId(g));
    } catch (e) {
      this.toast.show(extractError(e, 'Reject failed'), 'error');
    } finally {
      this.mutating.set(false);
    }
  }

  reviewOption(g: Record<string, unknown>, key: string): boolean {
    return Boolean((g['review'] as Record<string, unknown> | undefined)?.[key]);
  }

  async approveFinding(itemId: string): Promise<void> {
    if (this.mutating()) return;
    this.mutating.set(true);
    try {
      const g = this.grid();
      if ((await this.check.approve(itemId, 'Finding approved')) && g) await this.loadDetail(this.reviewId(g));
    } catch (e) {
      this.toast.show(extractError(e, 'Approve failed'), 'error');
    } finally {
      this.mutating.set(false);
    }
  }

  async rejectFinding(itemId: string): Promise<void> {
    const note = this.rejectNote.trim();
    if (!note || this.mutating()) return;
    this.mutating.set(true);
    try {
      const res = await this.api.client.POST('/api/knowledge/items/{item_id}/check', {
        params: { path: { item_id: itemId } },
        body: { verdict: 'reject', note },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Reject failed'), 'error');
        return;
      }
      this.cancelReject();
      this.toast.show('Finding rejected', 'info');
      const g = this.grid();
      if (g) await this.loadDetail(this.reviewId(g));
    } catch (e) {
      this.toast.show(extractError(e, 'Reject failed'), 'error');
    } finally {
      this.mutating.set(false);
    }
  }

  async compareBlind(reviewId: string): Promise<void> {
    if (this.comparingBlind()) return;
    this.comparingBlind.set(true);
    this.error.set('');
    const activeBefore = this.activeSlug();
    try {
      const res = await this.api.client.POST('/api/reviews/{ref}/compare-blind', {
        params: { path: { ref: reviewId } },
      });
      const stillActive = () => {
        if (activeBefore && this.activeSlug() !== activeBefore) return false;
        const cur = this.grid();
        return !cur || this.reviewId(cur) === reviewId;
      };
      if (!stillActive()) return;
      if (res.error) {
        const msg = extractError(res.error, 'Blind comparison failed');
        this.error.set(msg);
        this.toast.show(msg, 'error');
        return;
      }
      this.extraBlindPayload.set(res.data);
      await this.loadDetail(reviewId);
      if (!stillActive()) return;
      const parsed = parseCompareBlindResponse(res.data, this.grid());
      this.blindDiffs.set(parsed.diffs);
      this.blindHasData.set(parsed.hasBlindData);
      this.blindComparedCount.set(parsed.blindCount);
      this.blindChecked.set(true);
      if (!parsed.hasBlindData) {
        this.toast.show('No second-reader extraction yet — run blind second reader first', 'info');
      } else if (parsed.diffs.length === 0) {
        this.toast.show(`Blind comparison: 0 disagreements (${parsed.blindCount} paper(s) compared)`, 'success');
      } else {
        this.toast.show(`Blind comparison: ${parsed.diffs.length} disagreement(s)`, 'info');
      }
    } catch (e) {
      const msg = extractError(e, 'Blind comparison failed');
      this.error.set(msg);
      this.toast.show(msg, 'error');
    } finally {
      this.comparingBlind.set(false);
    }
  }

  // --- Step 3: Synthesize ---
  openInSynth(reviewSlug: string): void {
    void this.router.navigate(['/synth'], { queryParams: { review: reviewSlug } });
  }

  async exportReviewCsv(g: Record<string, unknown>): Promise<void> {
    const revId = this.reviewId(g);
    if (!revId || this.exportingCsv()) return;
    this.exportingCsv.set(true);
    try {
      const url = `/api/export/review/${encodeURIComponent(revId)}?fmt=csv`;
      const csv = await this.api.fetchExportText(url);
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = `review-${this.reviewSlug(g) || revId}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
      this.toast.show('Review exported as CSV', 'success');
    } catch (e) {
      this.toast.show(extractError(e, 'CSV export failed'), 'error');
    } finally {
      this.exportingCsv.set(false);
    }
  }

  async saveSynthFinding(reviewId: string): Promise<void> {
    const stmt = this.sfStatement.trim();
    if (!stmt) return;
    this.saving.set(true);
    this.error.set('');
    try {
      let answerRqId = this.sfAnswerRqId.trim();
      if (answerRqId.startsWith('review-q:')) {
        const parsedIdx = Number(answerRqId.slice('review-q:'.length));
        const opt = this.synthRqOptions().reviewOptions.find(
          (o) => o.value === answerRqId || (Number.isInteger(parsedIdx) && o.reviewIndex === parsedIdx),
        );
        if (!opt) {
          answerRqId = '';
        } else if (opt.existingId) {
          answerRqId = opt.existingId;
          this.sfAnswerRqId = answerRqId;
        } else {
          const rqRes = await this.api.client.POST('/api/knowledge/items', {
            body: {
              kind: 'question',
              statement: opt.statement,
              review_id: reviewId,
              quote_ids: [],
              supports: [],
              contests: [],
              answers: [],
            },
          });
          if (rqRes.data && typeof rqRes.data === 'object' && (rqRes.data as Record<string, unknown>)['id']) {
            const createdRq = rqRes.data as Record<string, unknown>;
            answerRqId = String(createdRq['id']);
            this.sfAnswerRqId = answerRqId;
            this.vaultItems.update((list) =>
              list.some((it) => String(it['id']) === answerRqId) ? list : [...list, createdRq],
            );
          } else {
            const errMsg = extractError(rqRes.error, 'Failed to create research question');
            const dupMatch = errMsg.match(/\b(rq-[0-9a-f]{6,})\b/i);
            if (dupMatch) {
              answerRqId = dupMatch[1];
              this.sfAnswerRqId = answerRqId;
            } else {
              this.error.set(errMsg);
              this.toast.show(errMsg, 'error');
              return;
            }
          }
        }
      }
      const grade = this.sfGradeLevel
        ? { overall: this.sfGradeLevel, basis: this.sfGradeBasis.trim() }
        : null;
      const res = await this.api.client.POST('/api/knowledge/items', {
        body: {
          kind: 'synthesized',
          statement: stmt,
          review_id: reviewId,
          answers: answerRqId ? [answerRqId] : [],
          grade,
          quote_ids: [],
          supports: [],
          contests: [],
        },
      });
      if (res.error) {
        const msg = extractError(res.error, 'Failed to save synthesized finding');
        this.error.set(msg);
        this.toast.show(msg, 'error');
        return;
      }
      this.sfStatement = '';
      this.sfAnswerRqId = '';
      this.sfGradeLevel = '';
      this.sfGradeBasis = '';
      this.toast.show('Synthesized finding saved', 'success');
      await Promise.all([this.loadDetail(reviewId), this.loadBase()]);
    } catch (e) {
      const msg = extractError(e, 'Failed to save synthesized finding');
      this.error.set(msg);
      this.toast.show(msg, 'error');
    } finally {
      this.saving.set(false);
    }
  }

  // --- Batch Cost Confirmation & Agent Jobs ---
  requestBatchConfirm(kind: BatchConfirmKind, g: Record<string, unknown>): void {
    const revId = this.reviewId(g);
    const revSlug = this.reviewSlug(g);
    const rows = this.gridRows(g);
    const cols = this.gridColumns(g);
    if (kind === 'screen_abstracts') {
      const candidateIds = this.screenableCandidates().map((s) => String(s['id']));
      if (candidateIds.length === 0) return;
      this.pendingBatchConfirm.set({
        ...buildBatchConfirmDetails({
          kind,
          paperCount: candidateIds.length,
          online: this.wsState.online(),
          settings: this.wsState.settings(),
        }),
        reviewId: revId,
        reviewSlug: revSlug,
        candidateIds,
      });
      return;
    }
    if (!this.wsState.online() || rows.length === 0) return;
    let emptyCellCount = 0;
    const totalCellCount = rows.length * cols.length;
    if (kind === 'fill_cells') {
      for (const row of rows) {
        const cells = (row['cells'] as Record<string, unknown> | undefined) ?? {};
        for (const col of cols) {
          const val = cells[String(col['key'] ?? '')];
          const isEmpty = !val || (Array.isArray(val) && val.length === 0);
          if (isEmpty) emptyCellCount += 1;
        }
      }
    }
    this.pendingBatchConfirm.set({
      ...buildBatchConfirmDetails({
        kind,
        paperCount: rows.length,
        columnCount: cols.length,
        emptyCellCount,
        totalCellCount,
        appraisal: this.reviewOption(g, 'appraisal'),
        settings: this.wsState.settings(),
      }),
      reviewId: revId,
      reviewSlug: revSlug,
    });
  }

  cancelBatchConfirm(): void {
    this.pendingBatchConfirm.set(null);
  }

  async confirmBatchAction(): Promise<void> {
    if (this.launchingJob()) return;
    const dlg = this.pendingBatchConfirm();
    const g = this.grid();
    this.pendingBatchConfirm.set(null);
    if (!dlg || !g) return;
    if (this.reviewId(g) !== dlg.reviewId) return;
    if (dlg.kind === 'fill_cells' || dlg.kind === 'blind_second_reader') {
      if (!this.wsState.online()) {
        this.toast.show(OFFLINE_AGENT_TOOLTIP, 'error');
        return;
      }
      if (this.gridRows(g).length === 0) {
        this.toast.show('Include at least one paper in Step 1 first', 'info');
        return;
      }
    }
    if (dlg.kind === 'fill_cells') {
      await this.launchJob('propose', 'cells --review ' + dlg.reviewSlug, 'Extraction fill job started');
    } else if (dlg.kind === 'blind_second_reader') {
      await this.launchJob('verify', '--blind ' + dlg.reviewSlug, 'Blind second-reader job started');
    } else if (dlg.kind === 'screen_abstracts') {
      await this.screenReviewAbstracts(g, dlg.candidateIds);
    }
  }

  async launchJob(cmd: 'propose' | 'verify', text: string, successMsg: string): Promise<void> {
    if (this.launchingJob()) return;
    this.launchingJob.set(true);
    try {
      const res = await this.api.client.POST('/api/jobs', {
        body: { cmd, text },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Failed to start job'), 'error');
        return;
      }
      this.toast.show(successMsg, 'success');
    } catch (e) {
      this.toast.show(extractError(e, 'Failed to start job'), 'error');
    } finally {
      this.launchingJob.set(false);
    }
  }

  // --- Helpers ---
  openQuoteRef(sourceSlug: string, quoteId: string): void {
    if (quoteId.startsWith('q-')) {
      this.cite.openItem(quoteId);
    } else {
      this.cite.openSource(sourceSlug);
    }
  }

  openQuoteObj(sourceSlug: string, q: Record<string, unknown>): void {
    const page = typeof q['page'] === 'number' ? q['page'] : undefined;
    const quote = q['text'] ? String(q['text']) : undefined;
    const blockId = q['block_id'] ? String(q['block_id']) : undefined;
    this.cite.openSource(sourceSlug, { page, quote, blockId });
  }

  reviewId(g: Record<string, unknown>): string {
    return String((g['review'] as Record<string, unknown>)?.['id'] ?? '');
  }

  reviewSlug(g: Record<string, unknown>): string {
    return String((g['review'] as Record<string, unknown>)?.['slug'] ?? '');
  }

  reviewTitle(g: Record<string, unknown>): string {
    return String((g['review'] as Record<string, unknown>)?.['title'] ?? '');
  }

  reviewQuestions(g: Record<string, unknown>): string[] {
    return ((g['review'] as Record<string, unknown>)?.['questions'] as string[] | undefined) ?? [];
  }

  reviewQuestionLabels(g: Record<string, unknown>): string[] {
    const byId = this.rqLabelById();
    return this.reviewQuestions(g).map((q) => resolveQuestionLabel(q, byId));
  }

  reviewQuestionsCount(r: Record<string, unknown>): number {
    return ((r['questions'] as unknown[] | undefined) ?? []).length;
  }

  reviewColumnsCount(r: Record<string, unknown>): number {
    return ((r['columns'] as unknown[] | undefined) ?? []).length;
  }

  reviewScope(g: Record<string, unknown>): Record<string, unknown> {
    return ((g['review'] as Record<string, unknown> | undefined)?.['scope'] as Record<string, unknown> | undefined) ?? {};
  }

  reviewScopeCollections(r: Record<string, unknown>): string[] {
    return extractReviewScopeCollections(r);
  }

  criteriaList(g: Record<string, unknown>, key: 'include' | 'exclude'): string[] {
    const crit = ((g['review'] as Record<string, unknown>)?.['criteria'] as Record<string, unknown> | undefined) ?? {};
    const val = crit[key];
    return Array.isArray(val) ? val.map(String) : [];
  }

  gridColumns(g: Record<string, unknown>): Record<string, unknown>[] {
    if (g === this.grid()) return this.gridColumnsList();
    return ((g['review'] as Record<string, unknown>)?.['columns'] as Record<string, unknown>[] | undefined) ?? [];
  }

  gridRows(g: Record<string, unknown>): Record<string, unknown>[] {
    if (g === this.grid()) return this.sortedGridRows();
    const raw = (g['rows'] as Record<string, unknown>[] | undefined) ?? [];
    return sortGridRows(raw, this.gridSort());
  }
}

import { Component, DestroyRef, ElementRef, HostListener, afterRenderEffect, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { ApiService, UploadError } from '../../core/api.service';
import { CiteModalService } from '../../core/cite-modal.service';
import { EventsService } from '../../core/events.service';
import { FocusTrapDirective } from '../../core/focus-trap';
import {
  computePageOffset,
  describePageNumbering,
  formatPageRef,
  offsetToAnchorPair,
  sourcePdfPageLabels,
} from '../../core/page-labels';
import { ToastService } from '../../core/toast.service';
import {
  READER_SPLIT_MAX_PCT,
  READER_SPLIT_MIN_PCT,
  clampSplitPct,
  extractError,
  readSplitPct,
  slugify,
  writeSplitPct,
} from '../../core/ui-utils';
import { WorkspaceStateService } from '../../core/workspace-state.service';
import {
  AnnotationsOverviewComponent,
  buildAnnotationJumpTarget,
  hasAnnotationComment,
} from '../../shared/annotations-overview.component';
import { ChatPanelComponent, ChatSendEvent } from '../../shared/chat-panel.component';
import { CheckBadgeComponent } from '../../shared/check-badge.component';
import { ExportMenuComponent } from '../../shared/export-menu.component';
import { OwnerBadgeComponent } from '../../shared/owner-badge.component';
import {
  SourceJumpTarget,
  SourceSelectionEvent,
  SourceViewerComponent,
} from '../../shared/source-viewer.component';

type DocType = 'expose' | 'manuscript' | 'thesis' | 'artifacts' | 'other';
type WorkbenchTab = 'overview' | 'citations' | 'findings' | 'highlights' | 'grade' | 'chat';
type CitationViewMode = 'refs' | 'occurrences' | 'anomalies';
type FindingCategory = 'all' | 'quality' | 'own_results' | 'materials' | 'cited_claims' | 'draft_followup';
type GradeStatusFilter = 'all' | 'ungraded' | 'graded';
export type CriterionSaveState = 'saving' | 'unsaved' | 'saved' | '';

export interface RubricCriterionRow {
  key: string;
  label: string;
  description: string;
}

export interface GradingSessionState {
  lastSlug: string;
  tabBySlug: Record<string, WorkbenchTab>;
  pageBySlug: Record<string, number>;
}

const GRADING_SESSION_KEY = 'litkit-grading-session-v1';
const LAST_RUBRIC_KEY = 'litkit-grading-last-rubric';
const LAST_DOCTYPE_KEY = 'litkit-grading-last-doctype';
const GRADING_SPLIT_STORAGE_KEY = 'litkit-grading-split-pct';
const GRADING_SPLIT_DEFAULT_PCT = 56;
const VALID_TABS: readonly WorkbenchTab[] = ['overview', 'citations', 'findings', 'highlights', 'grade', 'chat'];
const VALID_DOC_TYPES: readonly DocType[] = ['expose', 'manuscript', 'thesis', 'artifacts', 'other'];

interface PresetRubricDef {
  title: string;
  scale: string[];
  criteria: Array<{ key: string; label: string; description: string }>;
}

const PRESET_RUBRIC_DEFS: Record<string, PresetRubricDef> = {
  'expose-standard': {
    title: 'Exposée Assessment',
    scale: ['Strong', 'Acceptable', 'Needs revision', 'Missing'],
    criteria: [
      { key: 'problem_gap', label: 'Problem statement & research gap', description: 'Clear motivation and well-grounded gap in the literature.' },
      { key: 'rqs', label: 'Research questions & scope', description: 'Focused, answerable RQs aligned with the topic.' },
      { key: 'literature', label: 'Literature grounding & citation fidelity', description: 'Key prior work accurately represented and cited.' },
      { key: 'methodology', label: 'Planned methodology & feasibility', description: 'Appropriate design, sampling, analysis, and realistic timeline.' },
      { key: 'structure', label: 'Clarity, structure & academic style', description: 'Coherent argument and clean formal presentation.' },
    ],
  },
  'thesis-standard': {
    title: 'Thesis / Manuscript Grading',
    scale: ['1.0', '1.3', '1.7', '2.0', '2.3', '2.7', '3.0', '3.3', '3.7', '4.0', '5.0'],
    criteria: [
      { key: 'rqs_theory', label: 'Research questions & theoretical framing', description: 'Clear objectives grounded in relevant theory.' },
      { key: 'literature_citations', label: 'Literature review & citation accuracy', description: 'Comprehensive, critical synthesis with accurate citations.' },
      { key: 'methods_rigor', label: 'Methodology & execution rigor', description: 'Transparent, appropriate data collection and analysis.' },
      { key: 'results_evidence', label: 'Results & empirical grounding', description: 'Claims backed by data, tables, or attached materials.' },
      { key: 'discussion_limits', label: 'Discussion, contribution & limitations', description: 'Balanced interpretation without overclaiming.' },
      { key: 'writing_form', label: 'Academic writing & formal quality', description: 'Structure, clarity, figures, and bibliography hygiene.' },
    ],
  },
  'artifacts-interviews': {
    title: 'Intermediate Artifacts (Interviews / Data)',
    scale: ['Ready', 'Minor revisions', 'Major revisions', 'Insufficient'],
    criteria: [
      { key: 'guide_alignment', label: 'Alignment with interview guide / RQs', description: 'Core questions covered cleanly across participants.' },
      { key: 'interview_quality', label: 'Interview technique & neutrality', description: 'Non-leading prompts, adequate probing and follow-ups.' },
      { key: 'data_hygiene', label: 'Transcription, coding & anonymization', description: 'Consistent formatting, clear speaker labels, no PII leaks.' },
      { key: 'saturation_depth', label: 'Depth & analytic readiness', description: 'Sufficient richness to support the planned analysis.' },
    ],
  },
};

export function nextUniqueRubricSlug(baseSlug: string, existingSlugs: Iterable<string>): string {
  const taken = new Set<string>();
  for (const s of existingSlugs) {
    const clean = String(s ?? '').trim().toLowerCase();
    if (clean) taken.add(clean);
  }
  const cleanBase = slugify(baseSlug, 48) || 'rubric';
  if (!taken.has(cleanBase)) return cleanBase;
  let n = 2;
  const prefix = cleanBase.slice(0, 44).replace(/-+$/, '') || 'rubric';
  while (taken.has(`${prefix}-${n}`)) n += 1;
  return `${prefix}-${n}`;
}

export function findRubricCollision(
  title: string,
  rubrics: ReadonlyArray<Record<string, unknown>>,
): Record<string, unknown> | null {
  const cleanTitle = title.trim().toLowerCase();
  if (!cleanTitle) return null;
  const targetSlug = slugify(title, 48) || 'rubric';
  return (
    rubrics.find(
      (r) =>
        String(r['slug'] ?? '').trim().toLowerCase() === targetSlug ||
        String(r['title'] ?? '').trim().toLowerCase() === cleanTitle,
    ) ?? null
  );
}

export function countRubricUsage(
  rubricId: string,
  dossiers: ReadonlyArray<Record<string, unknown>>,
): number {
  const id = String(rubricId ?? '').trim();
  if (!id) return 0;
  let count = 0;
  for (const d of dossiers) {
    if (String(d['rubric_id'] ?? '').trim() === id) count += 1;
  }
  return count;
}

export function isOffScaleMark(mark: string, scale: ReadonlyArray<string>): boolean {
  const clean = String(mark ?? '').trim();
  if (!clean || scale.length === 0) return false;
  return !scale.includes(clean);
}

export function buildRubricCriteriaFromRows(
  rows: ReadonlyArray<{ key?: string; label: string; description?: string }>,
): Array<{ key: string; label: string; description: string }> {
  const used = new Set<string>();
  const out: Array<{ key: string; label: string; description: string }> = [];
  for (let idx = 0; idx < rows.length; idx += 1) {
    const label = String(rows[idx].label ?? '').trim();
    if (!label) continue;
    const rawKey = String(rows[idx].key ?? '').trim();
    const preservedKey = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(rawKey) ? rawKey : '';
    const baseKey = preservedKey || slugify(rawKey || label, 48) || `c_${idx + 1}`;
    let key = baseKey;
    let n = 2;
    while (used.has(key)) {
      key = `${baseKey.slice(0, 44)}-${n}`;
      n += 1;
    }
    used.add(key);
    out.push({ key, label, description: String(rows[idx].description ?? '').trim() });
  }
  return out;
}

export function parseBulkCriteriaText(text: string): Array<{ key: string; label: string; description: string }> {
  const rows: Array<{ key?: string; label: string; description: string }> = [];
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const pipeIdx = line.indexOf('|');
    const left = (pipeIdx >= 0 ? line.slice(0, pipeIdx) : line).trim();
    const desc = (pipeIdx >= 0 ? line.slice(pipeIdx + 1) : '').trim();
    const colon = left.indexOf(':');
    const prefix = colon > 0 ? left.slice(0, colon).trim() : '';
    const rest = colon > 0 ? left.slice(colon + 1).trim() : '';
    // Only treat `prefix: Label` as an explicit key when prefix is a lowercase identifier (e.g. `rigor: Methodological rigor`).
    // Title-cased labels like `Writing: style` or `Methods: design and analysis` stay intact!
    if (colon > 0 && rest && /^[a-z][a-z0-9_-]*$/.test(prefix)) {
      rows.push({ key: prefix, label: rest, description: desc });
    } else {
      rows.push({ label: left, description: desc });
    }
  }
  return buildRubricCriteriaFromRows(rows);
}

export function isCitationVerifiable(entry: Record<string, unknown> | null | undefined): boolean {
  return Boolean(String(entry?.['matched_source_id'] ?? '').trim());
}

export function filterVerifiableCitationIds(
  selectedIds: Iterable<string>,
  occurrences: ReadonlyArray<Record<string, unknown>>,
): string[] {
  const verifiable = new Set<string>();
  for (const occ of occurrences) {
    if (isCitationVerifiable(occ)) {
      const id = String(occ['id'] ?? '').trim();
      if (id) verifiable.add(id);
    }
  }
  const out: string[] = [];
  for (const id of selectedIds) {
    if (verifiable.has(id) && !out.includes(id)) out.push(id);
  }
  return out;
}

export function titleFromFilename(filename: string): string {
  const base = String(filename ?? '').replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '');
  return base.replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim();
}

export function parseAnnotationLine(ann: Record<string, unknown>): number | null {
  const direct = Number(ann['line'] ?? 0);
  if (Number.isFinite(direct) && direct >= 1) return Math.floor(direct);
  const sec = String(ann['section'] ?? '').trim();
  const m = sec.match(/^l\.(\d+)/i);
  return m ? Number(m[1]) : null;
}

export interface FindingQuoteEntry {
  key: 'thesis_quote' | 'claim_quote' | 'quote' | 'result_quote' | 'material_quote' | 'cited_quote';
  label: string;
  text: string;
  citedSource?: string;
}

export function extractFindingQuoteJumpLocator(
  finding: Record<string, unknown>,
  entry: FindingQuoteEntry,
  manuscriptId: string,
): { sourceId: string; page: number | null; line: number | null; quote: string } | null {
  if (entry.key === 'cited_quote') return null;
  const text = String(entry.text ?? '').trim();
  if (!text) return null;
  const p = finding['payload'] && typeof finding['payload'] === 'object'
    ? (finding['payload'] as Record<string, unknown>)
    : {};
  const attId = String(p['attachment_source_id'] ?? '').trim();
  const msId = String(manuscriptId ?? '').trim();
  const pageRaw = Number(p['page'] ?? 0);
  const lineRaw = Number(p['line'] ?? 0);
  const page = Number.isFinite(pageRaw) && pageRaw >= 1 ? Math.floor(pageRaw) : null;
  const line = Number.isFinite(lineRaw) && lineRaw >= 1 ? Math.floor(lineRaw) : null;

  if (entry.key === 'material_quote') {
    const sourceId = attId || msId;
    if (!sourceId) return null;
    // Let SourceViewer locate the passage directly inside the attachment so manuscript page numbers don't mislead it.
    return { sourceId, page: attId ? null : page, line: attId ? null : line, quote: text };
  }
  if (entry.key === 'result_quote') {
    if (!msId) return null;
    // Own-results passages often sit on a different page than the claim being audited.
    return { sourceId: msId, page: null, line: null, quote: text };
  }
  if (entry.key === 'thesis_quote' || entry.key === 'claim_quote') {
    if (!msId) return null;
    return { sourceId: msId, page, line, quote: text };
  }
  if (entry.key === 'quote' && typeof p['material_quote'] === 'string' && p['material_quote'].trim() && msId) {
    // In `materials` findings with both quotes, `quote` comes from the manuscript while `material_quote` comes from the attachment.
    return { sourceId: msId, page, line, quote: text };
  }
  const sourceId = attId || msId;
  if (!sourceId) return null;
  return { sourceId, page, line, quote: text };
}

export function extractFindingJumpLocator(
  finding: Record<string, unknown>,
  manuscriptId: string,
): { sourceId: string; page: number | null; line: number | null; quote?: string } | null {
  const p = finding['payload'] && typeof finding['payload'] === 'object'
    ? (finding['payload'] as Record<string, unknown>)
    : {};
  const attId = String(p['attachment_source_id'] ?? '').trim();
  const msId = String(manuscriptId ?? '').trim();
  const hasManuscriptQuote = Boolean(
    (typeof p['thesis_quote'] === 'string' && p['thesis_quote'].trim()) ||
    (typeof p['claim_quote'] === 'string' && p['claim_quote'].trim()) ||
    (typeof p['quote'] === 'string' && p['quote'].trim() && typeof p['material_quote'] === 'string' && p['material_quote'].trim()),
  );
  const sourceId = hasManuscriptQuote && msId ? msId : (attId || msId);
  if (!sourceId) return null;
  const pageRaw = Number(p['page'] ?? 0);
  const lineRaw = Number(p['line'] ?? 0);
  const page = Number.isFinite(pageRaw) && pageRaw >= 1 ? Math.floor(pageRaw) : null;
  const line = Number.isFinite(lineRaw) && lineRaw >= 1 ? Math.floor(lineRaw) : null;
  let quote: string | undefined;
  for (const key of ['quote', 'thesis_quote', 'claim_quote', 'material_quote', 'result_quote'] as const) {
    const val = typeof p[key] === 'string' ? p[key].trim() : '';
    if (val) {
      quote = val;
      break;
    }
  }
  return { sourceId, page, line, quote };
}

export function criterionRowStatus(opts: {
  saving: boolean;
  dirty: boolean;
  savedMark: string;
  savedComment: string;
}): CriterionSaveState {
  if (opts.saving) return 'saving';
  if (opts.dirty) return 'unsaved';
  if (opts.savedMark.trim() || opts.savedComment.trim()) return 'saved';
  return '';
}

export function readGradingSession(storage?: Pick<Storage, 'getItem'> | null): GradingSessionState {
  const empty: GradingSessionState = { lastSlug: '', tabBySlug: {}, pageBySlug: {} };
  try {
    const store = storage === undefined ? (typeof sessionStorage !== 'undefined' ? sessionStorage : null) : storage;
    if (!store) return empty;
    const raw = store.getItem(GRADING_SESSION_KEY);
    if (!raw) return empty;
    const parsed = JSON.parse(raw) as Partial<GradingSessionState>;
    const tabBySlug: Record<string, WorkbenchTab> = {};
    if (parsed.tabBySlug && typeof parsed.tabBySlug === 'object') {
      for (const [k, v] of Object.entries(parsed.tabBySlug)) {
        if (VALID_TABS.includes(v as WorkbenchTab)) tabBySlug[k] = v as WorkbenchTab;
      }
    }
    const pageBySlug: Record<string, number> = {};
    if (parsed.pageBySlug && typeof parsed.pageBySlug === 'object') {
      for (const [k, v] of Object.entries(parsed.pageBySlug)) {
        const n = Number(v);
        if (Number.isFinite(n) && n >= 1) pageBySlug[k] = Math.floor(n);
      }
    }
    return {
      lastSlug: typeof parsed.lastSlug === 'string' ? parsed.lastSlug : '',
      tabBySlug,
      pageBySlug,
    };
  } catch {
    return empty;
  }
}

export function writeGradingSession(
  state: GradingSessionState,
  storage?: Pick<Storage, 'setItem'> | null,
): void {
  try {
    const store = storage === undefined ? (typeof sessionStorage !== 'undefined' ? sessionStorage : null) : storage;
    if (!store) return;
    store.setItem(GRADING_SESSION_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota / privacy-mode errors.
  }
}

function readStoredPreference(key: string): string {
  try {
    return typeof localStorage !== 'undefined' ? (localStorage.getItem(key) ?? '') : '';
  } catch {
    return '';
  }
}

function writeStoredPreference(key: string, value: string): void {
  try {
    if (typeof localStorage === 'undefined') return;
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch {
    // Ignore storage quota / privacy-mode errors.
  }
}

const DOC_TYPE_LABELS: Record<string, string> = {
  expose: 'Exposée',
  thesis: 'Thesis',
  manuscript: 'Manuscript',
  artifacts: 'Artifacts',
  other: 'Other',
};

const CATEGORY_LABELS: Record<string, string> = {
  cited_claims: 'Citation',
  own_results: 'Own Results',
  materials: 'Materials',
  quality: 'Critique',
  draft_followup: 'Follow-up',
};

@Component({
  selector: 'lk-grading',
  standalone: true,
  imports: [
    FormsModule,
    FocusTrapDirective,
    OwnerBadgeComponent,
    CheckBadgeComponent,
    ExportMenuComponent,
    ChatPanelComponent,
    SourceViewerComponent,
    AnnotationsOverviewComponent,
  ],
  template: `
    @if (isRubricsRoute()) {
      <!-- ==================== VIEW B: RUBRICS MANAGER ==================== -->
      <div class="page-wrap">
        <header class="page-head row between">
          <div>
            <h1>Rubrics</h1>
            <p class="muted sub-line">Reusable grading scales and criteria (all marks and grades are strictly human-only).</p>
          </div>
          <div class="row">
            <button type="button" class="sm" [disabled]="saving()" (click)="seedRubric('expose-standard')">+ Exposée preset</button>
            <button type="button" class="sm" [disabled]="saving()" (click)="seedRubric('thesis-standard')">+ Thesis (1.0–5.0)</button>
            <button type="button" class="sm" [disabled]="saving()" (click)="seedRubric('artifacts-interviews')">+ Interviews preset</button>
            <button type="button" class="primary" (click)="toggleRubricForm()">
              {{ rubricFormOpen() ? 'Close' : '+ Custom Rubric' }}
            </button>
          </div>
        </header>

        @if (rubricsError()) {
          <div class="alert row between">
            <span>{{ rubricsError() }}</span>
            <button type="button" class="sm" (click)="retryLoadLists()">Retry</button>
          </div>
        }

        @if (pendingPresetCollision(); as presetKey) {
          <div class="alert warn row between">
            <span>
              Preset <strong>{{ presetTitle(presetKey) }}</strong> (<span class="mono">{{ presetKey }}</span>) already exists.
              Adding it directly would overwrite existing customizations.
            </span>
            <div class="row nowrap">
              <button type="button" class="primary sm" [disabled]="saving()" (click)="addPresetCopy(presetKey)">Add a copy</button>
              <button type="button" class="danger sm" [disabled]="saving()" (click)="confirmOverwritePreset(presetKey)">Overwrite existing</button>
              <button type="button" class="ghost sm" (click)="pendingPresetCollision.set('')">Cancel</button>
            </div>
          </div>
        }

        @if (rubricFormOpen()) {
          <section class="card" #rubricFormCard>
            <h2>{{ editingRubricSlug ? 'Edit Rubric' : 'New Custom Rubric' }}</h2>
            @if (editingRubricUsageCount() > 0) {
              <div class="alert warn">
                Used by {{ editingRubricUsageCount() }} {{ editingRubricUsageCount() === 1 ? 'dossier' : 'dossiers' }} —
                changing criteria keys or scale options affects those dossiers.
              </div>
            }
            @if (rubricFormCollision(); as col) {
              <div class="alert warn row between">
                <span>
                  A rubric named <strong>{{ col['title'] }}</strong> (<span class="mono">{{ col['slug'] }}</span>) already exists.
                </span>
                <div class="row nowrap">
                  <button type="button" class="primary sm" [disabled]="saving()" (click)="saveRubricAsCopy()">
                    Save as copy ({{ nextCopySlugForTitle(rbTitle) }})
                  </button>
                  <button type="button" class="ghost sm" (click)="rubricFormCollision.set(null)">Cancel</button>
                </div>
              </div>
            }
            @if (confirmSaveInUseRubric()) {
              <div class="alert warn row between">
                <span>
                  Used by {{ editingRubricUsageCount() }} {{ editingRubricUsageCount() === 1 ? 'dossier' : 'dossiers' }}.
                  Confirm updating criteria or scale for these dossiers?
                </span>
                <div class="row nowrap">
                  <button type="button" class="danger sm" [disabled]="saving()" (click)="saveRubric(true)">Confirm update</button>
                  <button type="button" class="ghost sm" (click)="confirmSaveInUseRubric.set(false)">Cancel</button>
                </div>
              </div>
            }
            <form class="stack" (ngSubmit)="saveRubric()">
              <div class="form-grid">
                <label class="field grow">
                  <span class="label">Title *</span>
                  <input
                    type="text"
                    [ngModel]="rbTitle"
                    (ngModelChange)="rbTitle = $event; rubricFormCollision.set(null)"
                    name="rbTitle"
                    placeholder="e.g. Master Thesis Seminar Rubric"
                    required
                  />
                </label>
                <label class="field grow">
                  <span class="label">Scale (comma-separated)</span>
                  <input type="text" [(ngModel)]="rbScaleText" name="rbScale" placeholder="1.0, 1.3, 1.7, 2.0, 2.3, 2.7, 3.0, 4.0, 5.0" required />
                </label>
              </div>

              <div class="field">
                <div class="row between">
                  <span class="label">Criteria</span>
                  <button type="button" class="ghost sm" (click)="addCriterionRow()">+ Add criterion</button>
                </div>
                <div class="stack-xs">
                  @for (row of rbCriteriaRows; track $index) {
                    <div class="crit-editor-row row">
                      <input
                        type="text"
                        class="grow"
                        [ngModel]="row.label"
                        (ngModelChange)="updateCriterionRow($index, 'label', $event)"
                        [name]="'rbRowLabel_' + $index"
                        placeholder="Criterion name (e.g. Research Questions)"
                      />
                      <input
                        type="text"
                        class="grow"
                        [ngModel]="row.description"
                        (ngModelChange)="updateCriterionRow($index, 'description', $event)"
                        [name]="'rbRowDesc_' + $index"
                        placeholder="Optional description or weight…"
                      />
                      <button
                        type="button"
                        class="ghost sm danger-text"
                        [disabled]="rbCriteriaRows.length <= 1"
                        (click)="removeCriterionRow($index)"
                        aria-label="Remove criterion"
                      >
                        ×
                      </button>
                    </div>
                  }
                </div>
              </div>

              <label class="field">
                <span class="label">Or bulk paste criteria (optional, one per line)</span>
                <textarea
                  [ngModel]="rbCriteriaText"
                  (ngModelChange)="onBulkCriteriaTextChange($event)"
                  name="rbCrit"
                  rows="2"
                  placeholder="rqs: Research Questions | Focused and aligned with methodology"
                ></textarea>
              </label>

              @if (rubricFormError()) {
                <div class="danger-text tiny-note">{{ rubricFormError() }}</div>
              }

              <div class="row end">
                <button type="button" class="ghost sm" (click)="cancelRubricForm()">Cancel</button>
                <button type="submit" class="primary sm" [disabled]="saving() || !rbTitle.trim()">
                  {{ saving() ? 'Saving…' : 'Save Rubric' }}
                </button>
              </div>
            </form>
          </section>
        }

        @if (!listLoadedOnce() && listLoading()) {
          <div class="empty">Loading rubrics…</div>
        } @else if (rubrics().length === 0 && !rubricsError()) {
          <div class="empty">
            No rubrics yet. Use a preset above (Exposée, Thesis 1.0–5.0, or Interviews) or create your own.
          </div>
        } @else if (rubrics().length > 0) {
          <div class="stack">
            @for (rb of rubrics(); track String(rb['id'])) {
              @let usage = rubricUsageCount(String(rb['id']));
              <section class="card">
                <div class="row between mb-xs">
                  <div>
                    <div class="row">
                      <h2 class="mb-0">{{ rb['title'] }}</h2>
                      @if (usage > 0) {
                        <span class="chip">Used by {{ usage }} {{ usage === 1 ? 'dossier' : 'dossiers' }}</span>
                      }
                    </div>
                    <div class="muted mono sub-meta">{{ rb['slug'] }} · Scale: {{ rubricScale(rb).join(' · ') }}</div>
                  </div>
                  <div class="row">
                    <button type="button" class="ghost sm" (click)="editRubric(rb)">Edit</button>
                    <lk-export-menu kind="rubric" [entityId]="String(rb['id'])" [compact]="true" />
                    @if (confirmDeleteRubricId() === String(rb['id'])) {
                      @if (usage > 0) {
                        <span class="danger-text tiny-note">
                          Used by {{ usage }} {{ usage === 1 ? 'dossier' : 'dossiers' }} — deleting unbinds it.
                        </span>
                      }
                      <button type="button" class="danger sm" (click)="deleteRubric(String(rb['id']))">Confirm delete</button>
                      <button type="button" class="ghost sm" (click)="confirmDeleteRubricId.set('')">Cancel</button>
                    } @else {
                      <button type="button" class="ghost sm danger-text" (click)="confirmDeleteRubricId.set(String(rb['id']))">Delete</button>
                    }
                  </div>
                </div>
                <div class="crit-chips">
                  @for (c of rubricCriteria(rb); track c.key) {
                    <div class="crit-item">
                      <strong>{{ c.label }}</strong>
                      @if (c.description) {
                        <span class="muted"> — {{ c.description }}</span>
                      }
                    </div>
                  }
                </div>
              </section>
            }
          </div>
        }
      </div>
    } @else if (!activeSlug()) {
      <!-- ==================== VIEW A: DOSSIERS LIST ==================== -->
      <div
        class="page-wrap"
        (dragenter)="onDossierDragEnter($event)"
        (dragover)="onDossierDragOver($event)"
        (dragleave)="onDossierDragLeave($event)"
        (drop)="onDossierDrop($event)"
      >
        <header class="page-head row between">
          <div>
            <h1>Grading Dossiers</h1>
            <p class="muted sub-line">
              {{ dossiers().length }} {{ dossiers().length === 1 ? 'dossier' : 'dossiers' }}
              @if (dossiers().length > 0) {
                · {{ gradedDossiersCount() }} of {{ dossiers().length }} graded
              }
              · check exposées, theses, manuscripts, or intermediate artifacts — isolated from your Research library
            </p>
          </div>
          <button type="button" class="primary" (click)="toggleCreateOpen()">
            {{ createOpen() ? 'Close' : '+ New Dossier' }}
          </button>
        </header>

        <section class="card upload-strip" [class.drag-over]="dossierDragOver()">
          <div class="row between upload-main">
            <div class="row grow upload-lead">
              <label class="btn sm" [class.disabled]="batchUploading()">
                Choose files
                <input
                  type="file"
                  multiple
                  accept=".pdf,.txt,.md"
                  class="sr-only"
                  [disabled]="batchUploading()"
                  (change)="onDossierFileSelect($event)"
                />
              </label>
              @if (batchUploading()) {
                <span class="muted" aria-live="polite">{{ batchUploadStatus() || 'Creating dossiers & scanning citations…' }}</span>
              } @else {
                <span class="muted drop-hint">Drop .pdf, .txt, or .md manuscripts anywhere on this page</span>
              }
            </div>

            <div class="row upload-opts">
              <select
                class="sm-select"
                [disabled]="batchUploading()"
                [ngModel]="quickDocType"
                (ngModelChange)="onQuickDocTypeChange($event)"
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
                [disabled]="batchUploading()"
                [ngModel]="quickRubricId()"
                (ngModelChange)="onQuickRubricChange($event)"
                name="qRubric"
                aria-label="Default rubric for dropped files"
              >
                <option value="">No rubric</option>
                @for (rb of rubrics(); track String(rb['id'])) {
                  <option [value]="String(rb['id'])">{{ rb['title'] }}</option>
                }
              </select>
              <input
                type="text"
                [disabled]="batchUploading()"
                [(ngModel)]="quickDraftLabel"
                name="qDraft"
                class="quick-draft-in"
                placeholder="Draft (opt.)"
                aria-label="Optional draft label for dropped files"
              />
            </div>
          </div>
        </section>

        @if (dossierUploadSummary(); as dus) {
          <div
            [class]="'alert row between ' + (dus.failures.length > 0 ? (dus.created.length > 0 ? 'warn' : '') : 'ok')"
            role="status"
          >
            <div class="stack-xs">
              @if (dus.created.length > 0) {
                <div>
                  <strong>Created {{ dus.created.length }} {{ dus.created.length === 1 ? 'dossier' : 'dossiers' }}.</strong>
                  @for (c of dus.created.slice(0, 5); track c.slug) {
                    <button type="button" class="link-btn alert-link ml-xs" (click)="openDossier(c.slug, true)">Open {{ c.title }} →</button>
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
            <button type="button" class="ghost sm" (click)="dossierUploadSummary.set(null)" aria-label="Dismiss upload summary">✕</button>
          </div>
        }

        @if (listError()) {
          <div class="alert row between">
            <span>{{ listError() }}</span>
            <button type="button" class="sm" (click)="retryLoadLists()">Retry</button>
          </div>
        }

        @if (createOpen()) {
          <section
            class="card"
            (dragover)="onNewDossierCardDragOver($event)"
            (drop)="onNewDossierCardDrop($event)"
          >
            <div class="row between mb-sm">
              <h2 class="mb-0">New Grading Dossier</h2>
              <button type="button" class="ghost sm" (click)="createOpen.set(false)">Cancel</button>
            </div>
            <form class="stack" (ngSubmit)="createDossier()">
              <div class="form-grid">
                <label class="field grow">
                  <span class="label">Title *</span>
                  <input
                    type="text"
                    [(ngModel)]="newTitle"
                    name="dTitle"
                    placeholder="e.g. Exposée — Jane Doe (or Interviews Batch 1)"
                    required
                  />
                </label>
                <label class="field">
                  <span class="label">Type</span>
                  <select [(ngModel)]="newDocType" name="dType">
                    <option value="expose">Exposée</option>
                    <option value="thesis">Thesis</option>
                    <option value="manuscript">Manuscript</option>
                    <option value="artifacts">Artifacts only (interviews / data)</option>
                    <option value="other">Other</option>
                  </select>
                </label>
                <label class="field small-field">
                  <span class="label">Draft label</span>
                  <input type="text" [(ngModel)]="newDraftLabel" name="dDraft" placeholder="v1" />
                </label>
              </div>

              <div class="form-grid">
                <label class="field grow">
                  <span class="label">Rubric (optional)</span>
                  <select [(ngModel)]="newRubricId" name="dRubric">
                    <option value="">None yet</option>
                    @for (rb of rubrics(); track String(rb['id'])) {
                      <option [value]="String(rb['id'])">{{ rb['title'] }}</option>
                    }
                  </select>
                </label>
                <label class="field grow">
                  <span class="label">Follows previous draft (optional)</span>
                  <select [(ngModel)]="newFollowsId" name="dFollows">
                    <option value="">None (first draft)</option>
                    @for (d of dossiers(); track String(d['source_id'])) {
                      <option [value]="String(d['source_id'])">{{ d['title'] }} ({{ d['slug'] }})</option>
                    }
                  </select>
                </label>
              </div>

              <div class="row between upload-row">
                <div class="row">
                  <label class="btn sm">
                    {{ newBodyFile ? newBodyFile.name : 'Choose thesis/manuscript file (.pdf, .md, .txt) — optional' }}
                    <input type="file" accept=".pdf,.md,.txt" class="sr-only" (change)="onNewBodyFile($event)" />
                  </label>
                  @if (newBodyFile) {
                    <button type="button" class="ghost sm" (click)="newBodyFile = null">Clear file</button>
                  } @else {
                    <span class="muted sub-hint">Can be added later (e.g. for interviews or CSVs first).</span>
                  }
                </div>
                <div class="row">
                  @if (!newTitle.trim() && !saving()) {
                    <span class="muted sub-hint">Enter a title to create</span>
                  }
                  <button type="submit" class="primary" [disabled]="saving() || !newTitle.trim()">
                    {{ saving() ? 'Creating…' : 'Create Dossier' }}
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
              [value]="searchQuery()"
              (input)="searchQuery.set($any($event.target).value)"
              class="search-input"
              placeholder="Search dossiers…"
              aria-label="Search dossiers"
            />
            <div class="seg" role="group" aria-label="Grading status filter">
              <button type="button" [class.active]="gradeFilter() === 'all'" (click)="gradeFilter.set('all')">
                All ({{ dossiers().length }})
              </button>
              <button type="button" [class.active]="gradeFilter() === 'ungraded'" (click)="gradeFilter.set('ungraded')">
                To grade ({{ dossiers().length - gradedDossiersCount() }})
              </button>
              <button type="button" [class.active]="gradeFilter() === 'graded'" (click)="gradeFilter.set('graded')">
                Graded ({{ gradedDossiersCount() }})
              </button>
            </div>
          </div>
          <div class="row">
            <button type="button" class="pill" [class.active]="typeFilter() === 'all'" (click)="typeFilter.set('all')">All</button>
            <button type="button" class="pill" [class.active]="typeFilter() === 'expose'" (click)="typeFilter.set('expose')">Exposée</button>
            <button type="button" class="pill" [class.active]="typeFilter() === 'thesis'" (click)="typeFilter.set('thesis')">Thesis</button>
            <button type="button" class="pill" [class.active]="typeFilter() === 'manuscript'" (click)="typeFilter.set('manuscript')">Manuscript</button>
            <button type="button" class="pill" [class.active]="typeFilter() === 'artifacts'" (click)="typeFilter.set('artifacts')">Artifacts</button>
          </div>
        </div>

        @if (!listLoadedOnce() && listLoading()) {
          <div class="empty">Loading grading dossiers…</div>
        } @else if (filteredDossiers().length === 0) {
          @if (!listError()) {
            <div class="empty">
              @if (dossiers().length === 0) {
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
                @for (d of filteredDossiers(); track String(d['source_id'])) {
                  <tr>
                    <td>
                      <button type="button" class="link-btn title-link" (click)="openDossier(String(d['slug']))">
                        {{ d['title'] }}
                      </button>
                      <div class="muted sub-meta">
                        <span class="chip">{{ docTypeLabel(d['doc_type']) }}</span>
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
                      <div class="muted sub-meta">
                        {{ d['attachments_count'] }} {{ Number(d['attachments_count']) === 1 ? 'attachment' : 'attachments' }} ·
                        {{ d['findings_confirmed'] }}/{{ d['findings_total'] }} confirmed
                      </div>
                    </td>
                    <td>
                      @let cs = asRecord(d['citation_summary']);
                      @if (Number(cs['total_occurrences'] || 0) > 0) {
                        <div>{{ cs['in_library_refs'] }}/{{ cs['unique_refs'] }} refs in library</div>
                        <div class="muted sub-meta">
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
                        <div class="muted sub-meta">{{ d['rubric_marked'] }}/{{ d['rubric_total'] }} criteria</div>
                      } @else if (!d['overall_grade']) {
                        <span class="muted">Ungraded</span>
                      }
                    </td>
                    <td class="col-act">
                      <div class="row nowrap">
                        <lk-export-menu kind="evaluation" [entityId]="String(d['evaluation_id'])" [compact]="true" />
                        @if (confirmDeleteDossierSlug() === String(d['slug'])) {
                          <div class="delete-confirm-inline">
                            <span class="danger-text tiny-meta">
                              Permanently deletes thesis file, {{ d['findings_total'] || 0 }} review note(s), marks, grade &amp; chat. Cannot be undone.
                            </span>
                            <div class="row nowrap">
                              <button
                                type="button"
                                class="danger sm"
                                [disabled]="deletingDossierSlug() === String(d['slug'])"
                                (click)="deleteDossier(String(d['source_id'] || d['slug']), String(d['slug']))"
                              >
                                {{ deletingDossierSlug() === String(d['slug']) ? 'Deleting…' : 'Confirm delete' }}
                              </button>
                              <button type="button" class="ghost sm" [disabled]="deletingDossierSlug() === String(d['slug'])" (click)="confirmDeleteDossierSlug.set('')">Cancel</button>
                            </div>
                          </div>
                        } @else {
                          <button type="button" class="ghost sm danger-text" (click)="confirmDeleteDossierSlug.set(String(d['slug']))">Delete</button>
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
    } @else {
      <!-- ==================== VIEW C: SPLIT-PANE GRADING WORKBENCH ==================== -->
      <div class="reader-shell">
        @if (dossierData(); as dd) {
          @let ev = asRecord(dd['evaluation']);
          @let ms = asRecord(dd['manuscript']);
          <header class="reader-toolbar">
            <div class="tb-left">
              <button type="button" class="ghost sm tb-back" (click)="backToDossiers()">← Dossiers</button>
              <span class="tb-title" [title]="String(ev['title'] || '')">{{ ev['title'] }}</span>
              <span class="chip tb-chip">{{ docTypeLabel(ev['doc_type']) }}</span>
              @if (ev['draft_label']) { <span class="chip mono tb-chip">{{ ev['draft_label'] }}</span> }
              @if (ev['overall_grade']) { <span class="chip ok-chip tb-chip">Grade: {{ ev['overall_grade'] }}</span> }
              @if (ms['has_body']) {
                <span class="tb-meta muted">{{ Number(ms['pages'] || 0) > 0 ? ms['pages'] + ' pp.' : ms['lines'] + ' l.' }}</span>
              }
              @if (followsInfo(); as fl) {
                <button
                  type="button"
                  class="link-btn sub-link tb-follows"
                  (click)="openDossier(String(fl['slug']))"
                  [title]="'Follows ' + fl['slug']"
                >
                  ↳ {{ fl['slug'] }}
                </button>
              }
              <span class="tb-sep" aria-hidden="true"></span>
              <div class="doc-strip row" [class.has-attachments]="attachments().length > 0">
                @if (!ms['has_body']) {
                  <span class="chip warn-chip tb-chip">No manuscript yet</span>
                }
                @if (ms['has_body'] || attachments().length > 0) {
                  <div class="doc-tabs row" role="tablist" aria-label="Dossier documents">
                    @if (ms['has_body']) {
                      <button
                        type="button"
                        role="tab"
                        class="pill doc-pill"
                        [class.active]="activeDoc()?.['id'] === ms['id']"
                        [attr.aria-selected]="activeDoc()?.['id'] === ms['id']"
                        (click)="selectActiveDoc(String(ms['id']))"
                      >
                        Main Document
                      </button>
                    }
                    @for (att of attachments(); track String(att['id'])) {
                      <button
                        type="button"
                        role="tab"
                        class="pill doc-pill"
                        [class.active]="activeDoc()?.['id'] === att['id']"
                        [attr.aria-selected]="activeDoc()?.['id'] === att['id']"
                        (click)="selectActiveDoc(String(att['id']))"
                        [title]="(att['resource_kind'] || 'file') + ': ' + att['title']"
                      >
                        <span class="muted">{{ att['resource_kind'] || 'file' }}:</span> {{ att['title'] }}
                      </button>
                    }
                  </div>
                }
              </div>
            </div>

            <div class="tb-right">
              @if (nextUngradedDossier(); as nextD) {
                <button
                  type="button"
                  class="ghost sm"
                  [attr.aria-label]="'Next ungraded dossier: ' + String(nextD['title'] || nextD['slug'])"
                  [title]="'Jump to next ungraded dossier: ' + String(nextD['title'] || nextD['slug'])"
                  (click)="openDossier(String(nextD['slug']))"
                >
                  Next ungraded →
                </button>
              }
              <label
                class="btn sm"
                [class.disabled]="uploadingBody()"
                [title]="ms['has_body'] ? 'Replace the main manuscript file (.pdf, .md, .txt) of this dossier in place' : 'Upload the main manuscript file (.pdf, .md, .txt) for this dossier'"
              >
                {{ uploadingBody() ? 'Uploading…' : (ms['has_body'] ? 'Replace Doc' : '+ Manuscript') }}
                <input
                  type="file"
                  accept=".pdf,.md,.txt"
                  class="sr-only"
                  [attr.aria-label]="ms['has_body'] ? 'Replace main manuscript file' : 'Upload main manuscript file'"
                  [disabled]="uploadingBody()"
                  (change)="onUploadBody($event)"
                />
              </label>
              <button
                type="button"
                class="sm"
                [class.active-btn]="attachBarOpen()"
                [attr.aria-expanded]="attachBarOpen()"
                (click)="attachBarOpen.set(!attachBarOpen())"
              >
                + Attach Material
              </button>
              <lk-export-menu kind="evaluation" [entityId]="String(ev['id'])" [compact]="true" />
              <button
                type="button"
                class="sm"
                [class.active-btn]="panelOpen()"
                [attr.aria-pressed]="panelOpen()"
                (click)="panelOpen.set(!panelOpen())"
              >
                Panel
              </button>
            </div>
          </header>

          @if (confirmReplaceBody() && pendingReplaceFile(); as repFile) {
            <section class="attach-drawer warn-drawer row between">
              <span>
                <strong>Replace existing manuscript file?</strong>
                The current file will be replaced with <span class="mono">{{ repFile.name }}</span>.
                @if (findings().length > 0) {
                  {{ findings().length }} existing {{ findings().length === 1 ? 'review note refers' : 'review notes refer' }} to its pages.
                }
              </span>
              <div class="row nowrap">
                <button type="button" class="danger sm" [disabled]="uploadingBody()" (click)="confirmUploadReplacementBody()">
                  {{ uploadingBody() ? 'Replacing…' : 'Confirm Replace' }}
                </button>
                <button type="button" class="ghost sm" [disabled]="uploadingBody()" (click)="cancelReplaceBody()">Cancel</button>
              </div>
            </section>
          }

          @if (attachBarOpen()) {
            <section class="attach-drawer row between">
              <div class="row grow">
                <select [(ngModel)]="attachKind" name="attKind" class="sm-select" aria-label="Attachment kind">
                  <option value="transcript">Interview / Transcript</option>
                  <option value="table">Table / CSV Data</option>
                  <option value="appendix">Appendix / Guide</option>
                  <option value="code">Codebook / Code</option>
                  <option value="data">Dataset</option>
                  <option value="other">Other</option>
                </select>
                <input
                  type="text"
                  [(ngModel)]="attachTitle"
                  name="attTitle"
                  class="grow"
                  placeholder="Optional title (defaults to filename)…"
                  aria-label="Attachment title"
                />
                <label class="btn primary sm" [class.disabled]="uploadingAtt()">
                  {{ uploadingAtt() ? 'Attaching…' : 'Choose file (.pdf, .txt, .md, .csv)' }}
                  <input type="file" multiple accept=".pdf,.txt,.md,.csv" class="sr-only" [disabled]="uploadingAtt()" (change)="onUploadAttachments($event)" />
                </label>
              </div>
              <button type="button" class="ghost sm" (click)="attachBarOpen.set(false)">Close</button>
            </section>
          }

          <div
            #readerBodyEl
            class="reader-body"
            [class.split-dragging]="splitDragging()"
            [style.--reader-left-pct]="leftPanePct() + '%'"
          >
            <!-- LEFT PANE: Shared Source Viewer (document switcher lives in slim header) -->
            <div class="reader-left" [class.full-width]="!panelOpen()">
              @if (activeDoc(); as doc) {
                @for (vKey of [viewerMountKey(doc)]; track vKey) {
                  <lk-source-viewer
                    [source]="doc"
                    mode="grading"
                    [jumpTarget]="viewerJump()"
                    [refreshTick]="viewerRefreshTick()"
                    [showAddPageToChat]="true"
                    (annotationsChange)="annotations.set($event)"
                    (pageChange)="onViewerPageChange($event)"
                    (discussSelection)="onDiscussSelection($event)"
                    (addComment)="onSelectionAddComment($event)"
                    (checkCitation)="onSelectionCheckCitation($event)"
                    (annotationAction)="onAnnotationAddComment($event)"
                    (addPageToChat)="onViewerAddPageToChat($event)"
                  />
                }
              } @else {
                <div class="empty-doc">
                  <div class="empty">
                    This dossier has no files yet. Click <strong>+ Manuscript</strong> for an exposée/manuscript, or <strong>+ Attach Material</strong> to upload interviews, CSVs, or appendices first.
                  </div>
                </div>
              }
            </div>

            <!-- RIGHT PANE: 5 Focused Grading Tabs -->
            @if (panelOpen()) {
              <div
                class="split-handle"
                [class.active]="splitDragging()"
                role="separator"
                aria-orientation="vertical"
                aria-label="Resize document and grading panel"
                tabindex="0"
                [attr.aria-valuenow]="Math.round(leftPanePct())"
                [attr.aria-valuemin]="splitMinPct"
                [attr.aria-valuemax]="splitMaxPct"
                title="Drag to resize · Double-click to reset"
                (pointerdown)="onSplitPointerDown($event)"
                (dblclick)="resetSplit()"
                (keydown)="onSplitKeydown($event)"
              ></div>
              <aside class="reader-right" aria-label="Grading companion panel">
                <div class="panel-head">
                  <nav class="panel-tabs" role="tablist" aria-label="Grading companion views">
                    <button type="button" role="tab" [class.active]="tab() === 'chat'" [attr.aria-selected]="tab() === 'chat'" (click)="openChatTab()">Chat</button>
                    <button
                      type="button"
                      role="tab"
                      [class.active]="tab() === 'highlights'"
                      [attr.aria-selected]="tab() === 'highlights'"
                      [title]="commentedAnnotationsCount() > 0 ? annotations().length + ' highlights · ' + commentedAnnotationsCount() + ' with comments' : 'Highlights & annotation comments'"
                      (click)="setActiveTab('highlights')"
                    >
                      Highlights @if (annotations().length > 0) { ({{ annotations().length }}) }
                    </button>
                    <button type="button" role="tab" [class.active]="tab() === 'findings'" [attr.aria-selected]="tab() === 'findings'" (click)="setActiveTab('findings')">
                      Review notes @if (findings().length > 0) { ({{ findings().length }}) }
                    </button>
                    <button type="button" role="tab" [class.active]="tab() === 'overview'" [attr.aria-selected]="tab() === 'overview'" (click)="setActiveTab('overview')">Overview</button>
                    <button type="button" role="tab" [class.active]="tab() === 'citations'" [attr.aria-selected]="tab() === 'citations'" (click)="openCitationsTab()">
                      Citations @if (citationTotal() > 0) { ({{ citationTotal() }}) }
                    </button>
                    <button type="button" role="tab" [class.active]="tab() === 'grade'" [attr.aria-selected]="tab() === 'grade'" (click)="setActiveTab('grade')">Grade</button>
                  </nav>

                  <div class="pop-anchor panel-check-anchor">
                    <button
                      type="button"
                      class="sm panel-check-btn"
                      [class.active-btn]="checkMenuOpen()"
                      [attr.aria-expanded]="checkMenuOpen()"
                      aria-haspopup="dialog"
                      (click)="toggleCheckMenu($event)"
                      title="Run targeted /verify checks on this dossier"
                    >
                      Check…
                    </button>
                    @if (checkMenuOpen()) {
                      <div class="popover-box check-pop" role="dialog" aria-label="Run dossier checks" (click)="$event.stopPropagation()">
                        <p class="muted tiny-note check-pop-hint">Agents record review notes as leads; confirming (✓) promotes them to your report.</p>
                        <div class="check-pop-list">
                          <button type="button" class="sm" [disabled]="!ws.online() || checkStarting()" (click)="runCheckFromMenu('quality')">
                            Check Critique &amp; Rigor
                          </button>
                          @if (ms['has_body']) {
                            <button type="button" class="sm" [disabled]="!ws.online() || checkStarting()" (click)="runCheckFromMenu('results')">
                              Check Own Results
                            </button>
                            <button
                              type="button"
                              class="sm"
                              [disabled]="!ws.online() || citBusy() || scanVerifyBusy()"
                              (click)="scanAndVerifyCitationsFromMenu()"
                            >
                              {{ scanVerifyBusy() ? 'Scanning…' : 'Scan & verify citations' }}
                            </button>
                          }
                          @if (attachments().length > 0) {
                            <button type="button" class="sm" [disabled]="!ws.online() || checkStarting()" (click)="runCheckFromMenu('materials')">
                              Check Attached Materials
                            </button>
                          }
                          @if (followsInfo()) {
                            <button type="button" class="sm" [disabled]="!ws.online() || checkStarting()" (click)="runCheckFromMenu('followup')">
                              Check Draft Follow-up
                            </button>
                          }
                          <button type="button" class="primary sm" [disabled]="!ws.online() || checkStarting()" (click)="runCheckFromMenu('')">
                            Run Full Check (/verify)
                          </button>
                        </div>
                        @if (!ws.online()) {
                          <div class="muted tiny-meta">Agent offline — check actions require a connected model backend.</div>
                        }
                      </div>
                    }
                  </div>
                </div>

                <div class="panel-body">
                  <!-- TAB 1: OVERVIEW -->
                  @if (tab() === 'overview') {
                    <div class="panel-scroll stack">
                      <p class="muted tiny-note overview-check-hint">Use <strong>Check…</strong> above to run targeted <span class="mono">/verify</span> checks; agents record review notes as leads until you confirm (✓) them.</p>

                      <section class="sub-card">
                        <h3>Summary</h3>
                        <div class="stat-grid">
                          <div class="stat-box">
                            <span class="stat-num">{{ confirmedFindingsCount() }}</span>
                            <span class="muted">Confirmed</span>
                          </div>
                          <div class="stat-box">
                            <span class="stat-num">{{ openFindingsCount() }}</span>
                            <span class="muted">To review</span>
                          </div>
                          <div class="stat-box">
                            <span class="stat-num">{{ citationSummary()['in_library_refs'] || 0 }}/{{ citationSummary()['unique_refs'] || 0 }}</span>
                            <span class="muted">Refs in library</span>
                          </div>
                          <div class="stat-box">
                            <span class="stat-num">{{ activeRubricGradedCount() }}/{{ activeRubricCriteria().length }}</span>
                            <span class="muted">Rubric graded</span>
                          </div>
                        </div>
                      </section>

                      <section class="sub-card">
                        <div class="row between mb-xs">
                          <h3 class="mb-0">Attached Materials ({{ attachments().length }})</h3>
                          <button type="button" class="ghost sm" (click)="attachBarOpen.set(true)">+ Attach</button>
                        </div>
                        @if (attachments().length === 0) {
                          <p class="muted mb-0">No interviews, CSV tables, or appendices attached yet.</p>
                        } @else {
                          <div class="stack-xs">
                            @for (att of attachments(); track String(att['id'])) {
                              <div class="att-row row between">
                                <button type="button" class="link-btn" (click)="selectActiveDoc(String(att['id']))">
                                  <span class="chip">{{ att['resource_kind'] || 'file' }}</span>
                                  {{ att['title'] }}
                                </button>
                                <div class="row nowrap">
                                  @if (confirmDeleteAttId() === String(att['id'])) {
                                    <button
                                      type="button"
                                      class="danger sm"
                                      [disabled]="deletingAttId() === String(att['id'])"
                                      (click)="deleteAttachment(String(att['id']))"
                                    >
                                      {{ deletingAttId() === String(att['id']) ? 'Removing…' : 'Confirm remove' }}
                                    </button>
                                    <button type="button" class="ghost sm" [disabled]="deletingAttId() === String(att['id'])" (click)="confirmDeleteAttId.set('')">Cancel</button>
                                  } @else {
                                    <button type="button" class="ghost sm danger-text" (click)="confirmDeleteAttId.set(String(att['id']))">Remove</button>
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
                          @if (metaDirty()) {
                            <span class="chip warn-chip">Unsaved</span>
                          }
                        </div>
                        <form class="stack-xs" (ngSubmit)="saveDossierMeta()">
                          <label class="field">
                            <span class="label">Title</span>
                            <input
                              type="text"
                              [ngModel]="metaTitle"
                              (ngModelChange)="metaTitle = $event; markMetaDirty()"
                              name="mTitle"
                              class="full-in"
                              placeholder="Dossier title"
                              required
                            />
                          </label>
                          <div class="row">
                            <select [ngModel]="metaDocType" (ngModelChange)="metaDocType = $event; markMetaDirty()" name="mDocType" class="sm-select" aria-label="Document type">
                              <option value="expose">Exposée</option>
                              <option value="thesis">Thesis</option>
                              <option value="manuscript">Manuscript</option>
                              <option value="artifacts">Artifacts only</option>
                              <option value="other">Other</option>
                            </select>
                            <input type="text" [ngModel]="metaDraftLabel" (ngModelChange)="metaDraftLabel = $event; markMetaDirty()" name="mDraft" class="small-in" placeholder="Draft (e.g. v1)" aria-label="Draft label" />
                          </div>
                          <div class="row">
                            <label class="field grow">
                              <span class="label">Follows previous draft</span>
                              <select
                                [ngModel]="metaFollowsId"
                                (ngModelChange)="metaFollowsId = $event; markMetaDirty()"
                                name="mFollows"
                                class="sm-select full-in"
                              >
                                <option value="">None (first draft)</option>
                                @for (d of otherDossiers(); track String(d['source_id'])) {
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
                                  @if (isViewingMainManuscript()) {
                                    <button
                                      type="button"
                                      class="ghost sm"
                                      (click)="setMetaPageAnchor(viewerPage(), 1)"
                                      [title]="'Map current PDF page ' + viewerPage() + ' to reference page 1'"
                                    >
                                      PDF p. {{ viewerPage() }} = p. 1
                                    </button>
                                  }
                                  @if (metaPageOffsetActive) {
                                    <button type="button" class="ghost sm" (click)="clearMetaPageAnchor()">
                                      {{ hasPdfPageLabels(ms) ? 'Use PDF labels' : 'Reset to 1–N' }}
                                    </button>
                                  }
                                </div>
                              </div>
                              <div class="muted tiny-meta">{{ describePageNumbering(ms) }}</div>
                              <div class="row page-anchor-row">
                                <label class="check-inline tiny-note">
                                  <input type="checkbox" [ngModel]="metaPageOffsetActive" (ngModelChange)="metaPageOffsetActive = $event; markMetaDirty()" name="mPgOffOn" />
                                  <span>Manual:</span>
                                </label>
                                <span class="muted tiny-meta">PDF p.</span>
                                <input
                                  type="number"
                                  class="page-in mono"
                                  min="1"
                                  [max]="Number(ms['pages'] || 1)"
                                  [disabled]="!metaPageOffsetActive"
                                  [ngModel]="metaPdfAnchor"
                                  (ngModelChange)="metaPdfAnchor = $event; markMetaDirty()"
                                  name="mPdfAnchor"
                                  aria-label="Technical PDF page"
                                />
                                <span class="muted tiny-meta">= Ref p.</span>
                                <input
                                  type="number"
                                  class="page-in mono"
                                  min="1"
                                  [disabled]="!metaPageOffsetActive"
                                  [ngModel]="metaRefAnchor"
                                  (ngModelChange)="metaRefAnchor = $event; markMetaDirty()"
                                  name="mRefAnchor"
                                  aria-label="Reference page number"
                                />
                              </div>
                            </div>
                          }
                          <div class="row end mt-xs">
                            <button type="submit" class="primary sm" [disabled]="saving() || !metaTitle.trim()">
                              {{ saving() ? 'Saving…' : 'Save Settings' }}
                            </button>
                          </div>
                        </form>
                      </section>
                    </div>
                  }

                  <!-- TAB 2: SELECTIVE CITATION AUDIT -->
                  @if (tab() === 'citations') {
                    <div class="panel-scroll stack">
                      @if (!ms['has_body']) {
                        <div class="empty">
                          Upload a manuscript file first to scan citations and selectively verify them against your Research library.
                        </div>
                      } @else {
                        <div class="row between">
                          <div class="row">
                            <span class="chip">{{ citationSummary()['style'] === 'numbered' ? 'Numbered [1]' : 'Author–Year' }}</span>
                            <span class="muted tiny-note">
                              {{ citationSummary()['total_occurrences'] || 0 }} occurrences ·
                              {{ citationSummary()['in_library_refs'] || 0 }}/{{ citationSummary()['unique_refs'] || 0 }} refs in library
                            </span>
                          </div>
                          <div class="row">
                            <button
                              type="button"
                              class="sm"
                              [disabled]="!ws.online() || citBusy() || scanVerifyBusy()"
                              (click)="scanAndVerifyCitations()"
                            >
                              {{ scanVerifyBusy() ? 'Scanning…' : 'Scan & verify citations' }}
                            </button>
                            <button type="button" class="ghost sm" [disabled]="citBusy()" (click)="rematchCitations()">Rematch</button>
                            <button type="button" class="ghost sm" [disabled]="citBusy()" (click)="scanCitations()">Rescan</button>
                          </div>
                        </div>

                        <!-- Selective Preset Bar -->
                        <section class="sub-card">
                          <div class="row between mb-xs">
                            <h3 class="mb-0">Selective Verification</h3>
                            <span class="muted tiny-note">{{ selectedVerifiableIds().length }} selected</span>
                          </div>
                          <div class="row preset-row">
                            <button type="button" class="pill" title="Select 10 stratified citations to verify with the Primary LLM (or verifier override)" (click)="applyCitationPreset('spot_check', 10)">Spot-check 10</button>
                            <button type="button" class="pill" (click)="applyCitationPreset('high_risk', 15)">High-risk (numbers/quotes)</button>
                            <button type="button" class="pill" (click)="applyCitationPreset('core_refs', 15)">Core refs</button>
                            <button type="button" class="pill" (click)="applyCitationPreset('all_in_library', 50)">All in library</button>
                            @if (citationSections().length > 0) {
                              <select class="sm-select" [ngModel]="presetSection()" (ngModelChange)="onSelectPresetSection($event)" name="pSec" aria-label="Select by section">
                                <option value="">By section…</option>
                                @for (sec of citationSections(); track sec) {
                                  <option [value]="sec">{{ sec }}</option>
                                }
                              </select>
                            }
                          </div>
                          <div class="row between mt-xs">
                            <button type="button" class="ghost sm" [disabled]="selectedVerifiableIds().length === 0" (click)="clearSelectedCitations()">Clear selection</button>
                            <button
                              type="button"
                              class="primary sm"
                              [disabled]="!ws.online() || verifyingCitations() || selectedVerifiableIds().length === 0"
                              [title]="selectedVerifiableIds().length === 0 ? 'Select at least one citation whose paper is in your Research library' : 'Verify selected in-library citations against their source PDFs'"
                              (click)="verifySelectedCitations()"
                            >
                              Verify selected ({{ selectedVerifiableIds().length }})
                            </button>
                          </div>
                        </section>

                        @if (Number(citationSummary()['missing_library_refs'] || 0) > 0) {
                          <section
                            class="sub-card cit-drop-bar row between"
                            [class.drag-over]="citDragOver()"
                            (dragenter)="onCitDragEnter($event)"
                            (dragover)="onCitDragOver($event)"
                            (dragleave)="onCitDragLeave($event)"
                            (drop)="onCitDrop($event)"
                          >
                            <div class="row grow">
                              <label class="btn sm" [class.disabled]="citUploadingPapers()">
                                {{ citUploadingPapers() ? 'Uploading…' : '+ Upload cited PDFs' }}
                                <input
                                  type="file"
                                  multiple
                                  accept=".pdf"
                                  class="sr-only"
                                  [disabled]="citUploadingPapers()"
                                  (change)="onCitBatchUpload($event)"
                                />
                              </label>
                              <span class="muted tiny-note" aria-live="polite">
                                {{ citUploadingPapers() ? (citUploadStatus() || 'Uploading & rematching…') : 'Drop cited PDFs here to add to Research library & rematch (' + citationSummary()['missing_library_refs'] + ' missing)' }}
                              </span>
                            </div>
                          </section>
                        }

                        <div class="row between">
                          <div class="seg" role="tablist">
                            <button type="button" [class.active]="citView() === 'refs'" (click)="citView.set('refs')">
                              References ({{ citationRefs().length }})
                            </button>
                            <button type="button" [class.active]="citView() === 'occurrences'" (click)="citView.set('occurrences')">
                              Occurrences ({{ citationOccurrences().length }})
                            </button>
                            <button type="button" [class.active]="citView() === 'anomalies'" (click)="citView.set('anomalies')">
                              Anomalies ({{ citationAnomalies().length }})
                            </button>
                          </div>
                          <input
                            type="search"
                            [value]="citFilter()"
                            (input)="citFilter.set($any($event.target).value)"
                            class="cit-search"
                            placeholder="Filter…"
                            aria-label="Filter citations"
                          />
                        </div>

                        @if (citView() === 'refs') {
                          @if (filteredCitationRefs().length === 0) {
                            <div class="empty">No citations detected. Click <strong>Rescan</strong> if you updated the document.</div>
                          } @else {
                            <div class="stack-xs">
                              @for (r of filteredCitationRefs(); track String(r['ref_key'])) {
                                <article class="cit-card">
                                  <div class="row between">
                                    <label
                                      class="row cit-check-lbl"
                                      [class.cit-check-disabled]="!isRefVerifiable(r)"
                                      [title]="isRefVerifiable(r) ? 'Select all occurrences of this reference to verify' : 'Not in library — upload the cited PDF first to verify'"
                                    >
                                      <input
                                        type="checkbox"
                                        [disabled]="!isRefVerifiable(r)"
                                        [checked]="isRefVerifiable(r) && isRefSelected(r)"
                                        [indeterminate]="isRefVerifiable(r) && isRefIndeterminate(r)"
                                        [title]="isRefVerifiable(r) ? 'Select all occurrences of this reference to verify' : 'Not in library — upload the cited PDF first to verify'"
                                        (change)="toggleRefSelection(r, $any($event.target).checked)"
                                      />
                                      <strong class="mono">{{ r['ref_key'] }}</strong>
                                      <span class="chip">×{{ r['count'] }}</span>
                                      @if (r['has_numbers']) { <span class="chip warn-chip">numbers</span> }
                                      @if (r['has_quote']) { <span class="chip">quote</span> }
                                    </label>
                                    @if (r['matched_source_id']) {
                                      <button type="button" class="link-btn tiny-link" (click)="cite.openSource(String(r['matched_slug'] || r['matched_source_id']))">
                                        ✓ In library →
                                      </button>
                                    } @else {
                                      <label class="btn ghost sm upload-ref-btn">
                                        + Upload PDF to Library
                                        <input type="file" accept=".pdf" class="sr-only" (change)="uploadMissingPaper($event, r)" />
                                      </label>
                                    }
                                  </div>
                                  @if (r['matched_title']) {
                                    <div class="muted tiny-meta">Matched paper: {{ r['matched_title'] }}</div>
                                  }
                                  @if (r['ref_text']) {
                                    <div class="muted tiny-note">{{ r['ref_text'] }}</div>
                                  }
                                  <div class="muted tiny-meta">
                                    {{ r['verified_count'] }}/{{ r['count'] }} verified
                                    @if (Number(r['issue_count'] || 0) > 0) {
                                      · <span class="danger-text">{{ r['issue_count'] }} issue(s)</span>
                                    }
                                  </div>
                                </article>
                              }
                            </div>
                          }
                        } @else if (citView() === 'occurrences') {
                          <div class="stack-xs">
                            @for (o of filteredCitationOccurrences(); track String(o['id'])) {
                              <article class="cit-card">
                                <div class="row between">
                                  <div class="row cit-check-lbl">
                                    <label
                                      class="row cit-check-lbl"
                                      [class.cit-check-disabled]="!isOccVerifiable(o)"
                                      [title]="isOccVerifiable(o) ? 'Select occurrence to verify' : 'Not in library — upload the cited PDF first to verify'"
                                    >
                                      <input
                                        type="checkbox"
                                        [disabled]="!isOccVerifiable(o)"
                                        [checked]="isOccVerifiable(o) && selectedCitationIds().has(String(o['id']))"
                                        [title]="isOccVerifiable(o) ? 'Select occurrence to verify' : 'Not in library — upload the cited PDF first to verify'"
                                        (change)="toggleCitationId(String(o['id']), $any($event.target).checked)"
                                      />
                                      <strong class="mono">{{ o['ref_key'] }}</strong>
                                    </label>
                                    @if (o['page'] || o['line_no']) {
                                      <button
                                        type="button"
                                        class="link-btn mono tiny-link"
                                        (click)="jumpToLocation(String(ms['id']), o['page'], o['line_no'], o['citing_text'])"
                                      >
                                        {{ o['page'] ? formatDocPage(ms, Number(o['page'])) : 'l. ' + o['line_no'] }}
                                      </button>
                                    }
                                    @if (o['section']) { <span class="muted tiny-meta">{{ o['section'] }}</span> }
                                  </div>
                                  <div class="row">
                                    @if (!isOccVerifiable(o)) {
                                      <span class="chip muted">Not in library</span>
                                    }
                                    @if (isCitationMismatchActive(o)) {
                                      <span class="chip danger-chip">Quote mismatch</span>
                                      <button
                                        type="button"
                                        class="ghost sm"
                                        [disabled]="dismissingMismatchId() === String(o['id'])"
                                        (click)="dismissQuoteMismatch(o)"
                                      >
                                        {{ dismissingMismatchId() === String(o['id']) ? 'Clearing…' : 'Dismiss warning' }}
                                      </button>
                                    } @else if (o['quote_match'] === 'exact') {
                                      <span class="chip ok-chip">Quote exact</span>
                                    }
                                    @if (o['finding_verdict']) {
                                      <span class="chip" [class.ok-chip]="o['finding_verdict'] === 'supported'" [class.danger-chip]="o['finding_verdict'] !== 'supported'">
                                        {{ o['finding_verdict'] }}
                                      </span>
                                    }
                                  </div>
                                </div>
                                <button
                                  type="button"
                                  class="quote-snippet quote-jump-btn"
                                  (click)="jumpToLocation(String(ms['id']), o['page'], o['line_no'], o['citing_text'])"
                                  title="Jump to this citation passage in text"
                                >
                                  <span class="prose-xs">“{{ o['citing_text'] }}”</span>
                                </button>
                                <div class="row between tiny-meta">
                                  <div class="row">
                                    @for (fl of stringList(o['flags']); track fl) {
                                      <span class="chip">{{ fl }}</span>
                                    }
                                  </div>
                                  @if (o['matched_source_id']) {
                                    <button type="button" class="link-btn tiny-link" (click)="cite.openSource(String(o['matched_slug'] || o['matched_source_id']))">
                                      Inspect {{ o['matched_slug'] }} →
                                    </button>
                                  }
                                </div>
                                @if (o['finding_comment']) {
                                  <div class="finding-note-box">{{ o['finding_comment'] }}</div>
                                }
                              </article>
                            }
                          </div>
                        } @else {
                          @if (citationAnomalies().length === 0) {
                            <div class="empty">No reference-list mismatches detected.</div>
                          } @else {
                            <div class="stack-xs">
                              @for (a of citationAnomalies(); track String(a['id'])) {
                                <article class="cit-card">
                                  <div class="row between">
                                    <strong class="mono">{{ a['ref_key'] }}</strong>
                                    <span class="chip warn-chip">
                                      {{ a['entry_type'] === 'bib_only' ? 'In References, never cited' : 'Cited in text, missing in References' }}
                                    </span>
                                  </div>
                                  @if (a['ref_text']) {
                                    <div class="muted tiny-note">{{ a['ref_text'] }}</div>
                                  }
                                </article>
                              }
                            </div>
                          }
                        }
                      }
                    </div>
                  }

                  <!-- TAB 3: REVIEW NOTES -->
                  @if (tab() === 'findings') {
                    <div class="panel-scroll stack">
                      <div class="row between">
                        <div class="row filter-pills">
                          <button type="button" class="pill" [class.active]="findingFilter() === 'all'" (click)="findingFilter.set('all')">All</button>
                          <button type="button" class="pill" [class.active]="findingFilter() === 'quality'" (click)="findingFilter.set('quality')">Critique</button>
                          <button type="button" class="pill" [class.active]="findingFilter() === 'cited_claims'" (click)="findingFilter.set('cited_claims')">Citations</button>
                          <button type="button" class="pill" [class.active]="findingFilter() === 'materials'" (click)="findingFilter.set('materials')">Materials</button>
                          <button type="button" class="pill" [class.active]="findingFilter() === 'own_results'" (click)="findingFilter.set('own_results')">Results</button>
                          <button type="button" class="pill" [class.active]="findingFilter() === 'draft_followup'" (click)="findingFilter.set('draft_followup')">Follow-up</button>
                        </div>
                        <button
                          type="button"
                          class="primary sm"
                          (click)="toggleCommentForm()"
                          title="Add a review note to this dossier"
                        >
                          {{ commentFormOpen() ? 'Close' : '+ Review note' }}
                        </button>
                      </div>

                      @if (commentFormOpen()) {
                        <form class="sub-card stack-xs" (ngSubmit)="submitHumanComment()">
                          <div class="row">
                            <select [(ngModel)]="newCommentCategory" name="cCat" class="sm-select" aria-label="Review note category">
                              <option value="quality">Critique</option>
                              <option value="cited_claims">Citation</option>
                              <option value="materials">Materials</option>
                              <option value="own_results">Own Results</option>
                              <option value="draft_followup">Follow-up</option>
                            </select>
                            <input type="text" [(ngModel)]="newCommentVerdict" name="cVerdict" class="small-in" placeholder="Label (e.g. note, gap)" aria-label="Review note label" />
                            <input type="number" [(ngModel)]="newCommentPage" name="cPage" class="page-in" placeholder="p." aria-label="Page number" />
                            <input type="number" [(ngModel)]="newCommentLine" name="cLine" class="page-in" placeholder="l." aria-label="Line number" />
                          </div>
                          @if (newCommentSourceLabel) {
                            <div class="row between tiny-meta">
                              <span class="chip">Attachment: {{ newCommentSourceLabel }}</span>
                              <button type="button" class="ghost sm" (click)="clearCommentTargetAttachment()">Unbind attachment</button>
                            </div>
                          }
                          @if (newCommentQuote) {
                            <div class="quote-snippet">“{{ newCommentQuote }}”</div>
                          }
                          <textarea
                            #reviewNoteTextarea
                            [(ngModel)]="newCommentText"
                            name="cText"
                            rows="3"
                            placeholder="Write your review note… (Cmd/Ctrl+Enter to save)"
                            aria-label="Review note"
                            (keydown)="onReviewNoteKeydown($event)"
                            required
                          ></textarea>
                          <div class="row end">
                            <button type="button" class="ghost sm" (click)="clearCommentForm()">Cancel</button>
                            <button type="submit" class="primary sm" [disabled]="commentSaving() || !newCommentText.trim()">
                              {{ commentSaving() ? 'Saving…' : 'Save Review Note' }}
                            </button>
                          </div>
                        </form>
                      }

                      @if (filteredFindings().length === 0) {
                        <div class="empty">No review notes yet. Run a check via <strong>Check…</strong> or add a review note above.</div>
                      } @else {
                        <div class="stack-xs">
                          @for (f of filteredFindings(); track String(f['id'])) {
                            <article class="finding-card">
                              <div class="row between">
                                <div class="row">
                                  <span class="chip">{{ categoryLabel(f['category']) }}</span>
                                  <span class="chip mono">{{ f['verdict_kind'] }}</span>
                                  @if (findingAttachmentTitle(f); as attName) {
                                    <span class="chip">{{ attName }}</span>
                                  }
                                  @if (findingPage(f) || findingLine(f)) {
                                    <button type="button" class="link-btn mono tiny-link" (click)="jumpToFinding(f)">
                                      {{ findingPage(f) ? formatFindingPage(f) : 'l. ' + findingLine(f) }}
                                    </button>
                                  } @else if (findingAttachmentTitle(f)) {
                                    <button type="button" class="link-btn tiny-link" (click)="jumpToFinding(f)">Open attachment →</button>
                                  }
                                </div>
                                <div class="row">
                                  <lk-owner-badge
                                    [owner]="String(f['owner'] || 'agent')"
                                    [originActor]="f['origin_actor'] ? String(f['origin_actor']) : null"
                                    [originModel]="f['origin_model'] ? String(f['origin_model']) : null"
                                  />
                                  <lk-check-badge [state]="String(f['check_state'] || 'unchecked')" />
                                </div>
                              </div>

                              @if (f['ai_comment']) {
                                <div class="prose-xs">{{ f['ai_comment'] }}</div>
                              }
                              @if (f['check_note']) {
                                <div class="human-note">{{ f['check_note'] }}</div>
                              }

                              @for (ex of findingQuotes(f); track $index) {
                                <button
                                  type="button"
                                  class="quote-snippet quote-jump-btn"
                                  (click)="jumpToFindingQuote(f, ex)"
                                  [title]="ex.citedSource ? 'Inspect passage in cited library paper' : 'Jump to this passage in text'"
                                >
                                  <span class="quote-snippet-head">
                                    <span class="tiny-meta muted">{{ ex.label }}</span>
                                    <span class="quote-jump-hint">{{ ex.citedSource ? 'Inspect cited paper →' : 'Jump to passage →' }}</span>
                                  </span>
                                  <span class="quote-snippet-body">“{{ ex.text }}”</span>
                                </button>
                              }

                              <div class="row between mt-xs">
                                <div class="row">
                                  @if (f['owner'] !== 'human' || f['check_state'] !== 'checked') {
                                    <button type="button" class="primary sm" (click)="checkFinding(String(f['id']), 'confirm')">Confirm ✓</button>
                                  }
                                  @if (f['check_state'] !== 'rejected') {
                                    <button type="button" class="danger sm" (click)="checkFinding(String(f['id']), 'dismiss')">Dismiss ✗</button>
                                  }
                                  <button type="button" class="ghost sm" (click)="startEditFindingNote(f)">Edit note</button>
                                </div>
                                <div class="row nowrap">
                                  @if (confirmDeleteFindingId() === String(f['id'])) {
                                    <button
                                      type="button"
                                      class="danger sm"
                                      [disabled]="deletingFindingId() === String(f['id'])"
                                      (click)="deleteFinding(String(f['id']))"
                                    >
                                      {{ deletingFindingId() === String(f['id']) ? 'Deleting…' : 'Confirm delete' }}
                                    </button>
                                    <button type="button" class="ghost sm" [disabled]="deletingFindingId() === String(f['id'])" (click)="confirmDeleteFindingId.set('')">Cancel</button>
                                  } @else {
                                    <button type="button" class="ghost sm danger-text" (click)="confirmDeleteFindingId.set(String(f['id']))">Delete</button>
                                  }
                                </div>
                              </div>
                            </article>
                          }
                        </div>
                      }
                    </div>
                  }

                  <!-- TAB 4: HIGHLIGHTS & ANNOTATION COMMENTS -->
                  @if (tab() === 'highlights') {
                    <div class="panel-scroll">
                      <lk-annotations-overview
                        [annotations]="annotations()"
                        [source]="activeDoc()"
                        [docLabel]="attachments().length > 0 && activeDoc() ? (activeDoc()?.['id'] === ms['id'] ? 'Main Document' : String(activeDoc()?.['title'] || '')) : ''"
                        mode="grading"
                        (jump)="jumpToAnnotation($event)"
                        (promote)="onAnnotationAddComment($event)"
                        (changed)="viewerRefreshTick.update(n => n + 1)"
                      />
                    </div>
                  }

                  <!-- TAB 5: RUBRIC & OVERALL GRADE -->
                  @if (tab() === 'grade') {
                    <div class="panel-scroll stack">
                      <section class="sub-card">
                        <div class="row between mb-xs">
                          <h3 class="mb-0">Overall Grade &amp; Assessment (Human-only)</h3>
                          @if (gradeDirty()) {
                            <span class="chip warn-chip">Unsaved</span>
                          } @else if (ev['overall_grade'] || ev['overall_comment']) {
                            <span class="chip ok-chip">Saved</span>
                          }
                        </div>
                        <form class="stack-xs" (ngSubmit)="saveOverallGrade()">
                          <div class="row">
                            <input
                              type="text"
                              [ngModel]="overallGradeDraft"
                              (ngModelChange)="overallGradeDraft = $event; markGradeDirty()"
                              name="oGrade"
                              class="small-in"
                              placeholder="e.g. 1.7 / Pass"
                              aria-label="Overall grade"
                            />
                            <button type="submit" class="primary sm" [disabled]="saving()">Save Grade</button>
                          </div>
                          <textarea
                            [ngModel]="overallCommentDraft"
                            (ngModelChange)="overallCommentDraft = $event; markGradeDirty()"
                            name="oComment"
                            rows="3"
                            placeholder="Overall feedback summary for the exported grading report…"
                          ></textarea>
                        </form>
                      </section>

                      <section class="sub-card">
                        <div class="row between mb-xs">
                          <h3 class="mb-0">Rubric</h3>
                          <div class="row">
                            <select [ngModel]="selectedRubricId()" (ngModelChange)="selectRubric($event)" name="selRub" class="sm-select">
                              <option value="">Select rubric…</option>
                              @for (rb of rubrics(); track String(rb['id'])) {
                                <option [value]="String(rb['id'])">{{ rb['title'] }}</option>
                              }
                            </select>
                            <button type="button" class="ghost sm" (click)="openRubricsPage()">Manage</button>
                          </div>
                        </div>

                        @if (activeRubric(); as rb) {
                          @let scale = rubricScale(rb);
                          <div class="stack-xs">
                            @for (cr of rubricCriteria(rb); track cr.key) {
                              @let status = criterionStatus(cr.key);
                              @let curMark = markDraft(cr.key);
                              <div class="rubric-row">
                                <div class="row between">
                                  <div class="row">
                                    <strong>{{ cr.label }}</strong>
                                    @if (status === 'saving') {
                                      <span class="chip">Saving…</span>
                                    } @else if (status === 'unsaved') {
                                      <span class="chip warn-chip">Unsaved</span>
                                    } @else if (status === 'saved') {
                                      <span class="chip ok-chip">Saved</span>
                                    }
                                  </div>
                                  <div class="row">
                                    @if (scale.length > 0) {
                                      <select
                                        class="sm-select"
                                        [ngModel]="curMark"
                                        (ngModelChange)="setMarkDraft(cr.key, $event)"
                                        (change)="onRubricMarkSelectChange(cr.key, $any($event.target).value)"
                                        [name]="'mk_' + cr.key"
                                      >
                                        <option value="">—</option>
                                        @if (isMarkOffScale(curMark, scale)) {
                                          <option [value]="curMark">{{ curMark }} (no longer on the scale)</option>
                                        }
                                        @for (opt of scale; track opt) {
                                          <option [value]="opt">{{ opt }}</option>
                                        }
                                      </select>
                                    } @else {
                                      <input
                                        type="text"
                                        class="small-in"
                                        [ngModel]="curMark"
                                        (ngModelChange)="setMarkDraft(cr.key, $event)"
                                        (blur)="onRubricNoteBlur(cr.key)"
                                        [name]="'mk_' + cr.key"
                                        placeholder="Mark…"
                                      />
                                    }
                                    <button type="button" class="sm" (click)="saveRubricMark(cr.key)">Save</button>
                                  </div>
                                </div>
                                @if (cr.description) {
                                  <div class="muted tiny-meta">{{ cr.description }}</div>
                                }
                                <input
                                  type="text"
                                  class="full-in"
                                  [ngModel]="markCommentDraft(cr.key)"
                                  (ngModelChange)="setMarkCommentDraft(cr.key, $event)"
                                  (blur)="onRubricNoteBlur(cr.key)"
                                  [name]="'mc_' + cr.key"
                                  placeholder="Criterion note…"
                                />
                              </div>
                            }
                          </div>
                        } @else {
                          <div class="stack-xs">
                            <p class="muted mb-0">Choose a rubric above, apply a quick preset, or create a custom rubric right here:</p>
                            <div class="row check-grid">
                              <button type="button" class="sm" [disabled]="saving()" (click)="applyOrSeedPresetOnDossier('expose-standard')">
                                Use Exposée preset
                              </button>
                              <button type="button" class="sm" [disabled]="saving()" (click)="applyOrSeedPresetOnDossier('thesis-standard')">
                                Use Thesis (1.0–5.0)
                              </button>
                              <button type="button" class="sm" [disabled]="saving()" (click)="applyOrSeedPresetOnDossier('artifacts-interviews')">
                                Use Interviews preset
                              </button>
                              <button type="button" class="ghost sm" (click)="toggleInlineRubric()">
                                {{ inlineRubricOpen() ? 'Close creator' : '+ Create custom rubric' }}
                              </button>
                            </div>
                            @if (inlineRubricOpen()) {
                              <form class="stack-xs inline-rubric-box" (ngSubmit)="createAndBindInlineRubric()">
                                <input
                                  type="text"
                                  [(ngModel)]="inlineRbTitle"
                                  name="inRbTitle"
                                  class="full-in"
                                  placeholder="Rubric title (e.g. Seminar Thesis Rubric)"
                                  required
                                />
                                <input
                                  type="text"
                                  [(ngModel)]="inlineRbScale"
                                  name="inRbScale"
                                  class="full-in"
                                  placeholder="Scale (comma-separated, e.g. 1.0, 1.3, 1.7, 2.0, 3.0, 4.0, 5.0)"
                                  required
                                />
                                @for (row of inlineRbRows; track $index) {
                                  <div class="row">
                                    <input
                                      type="text"
                                      class="grow"
                                      [ngModel]="row.label"
                                      (ngModelChange)="updateInlineCriterionRow($index, 'label', $event)"
                                      [name]="'inRowLbl_' + $index"
                                      placeholder="Criterion name"
                                    />
                                    <input
                                      type="text"
                                      class="grow"
                                      [ngModel]="row.description"
                                      (ngModelChange)="updateInlineCriterionRow($index, 'description', $event)"
                                      [name]="'inRowDesc_' + $index"
                                      placeholder="Description (optional)"
                                    />
                                    <button
                                      type="button"
                                      class="ghost sm danger-text"
                                      [disabled]="inlineRbRows.length <= 1"
                                      (click)="removeInlineCriterionRow($index)"
                                      aria-label="Remove criterion"
                                    >
                                      ×
                                    </button>
                                  </div>
                                }
                                <div class="row between">
                                  <button type="button" class="ghost sm" (click)="addInlineCriterionRow()">+ Add criterion</button>
                                  <button type="submit" class="primary sm" [disabled]="saving() || !inlineRbTitle.trim()">
                                    {{ saving() ? 'Creating…' : 'Create & Bind Rubric' }}
                                  </button>
                                </div>
                              </form>
                            }
                          </div>
                        }
                      </section>
                    </div>
                  }

                  <!-- TAB 6: MANUSCRIPT CHAT -->
                  @if (tab() === 'chat') {
                    <div class="chat-tab-wrap">
                      <div class="grading-chat-bar row between">
                        <div class="grading-hist-anchor">
                          <button
                            type="button"
                            class="ghost sm grading-hist-btn"
                            [class.active-btn]="gradingHistoryOpen()"
                            [attr.aria-expanded]="gradingHistoryOpen()"
                            (click)="toggleGradingHistory($event)"
                            title="Browse and switch past chats for this dossier"
                          >
                            <span class="grading-hist-lbl">{{ gradingChat() ? gradingChatLabel(gradingChat()!) : 'Chats' }}</span>
                            <span class="mono muted">({{ gradingChats().length }}) ▾</span>
                          </button>

                          @if (gradingHistoryOpen()) {
                            <div class="grading-hist-pop" role="region" aria-label="Past dossier chats" (click)="$event.stopPropagation()">
                              <div class="row between grading-hist-head">
                                <span class="pop-title">Chat History ({{ gradingChats().length }})</span>
                                <button
                                  type="button"
                                  class="primary sm"
                                  [disabled]="gradingChatBusy()"
                                  (click)="startNewGradingChat()"
                                >
                                  {{ creatingGradingChat() ? 'Starting…' : '+ New chat' }}
                                </button>
                              </div>
                              @if (gradingChats().length === 0) {
                                <div class="muted grading-hist-empty">No past chats yet.</div>
                              } @else {
                                <div class="grading-hist-list" role="list" aria-label="Past dossier chats">
                                  @for (ch of gradingChats(); track String(ch['id'])) {
                                    <div
                                      class="grading-hist-item"
                                      role="listitem"
                                      [class.active]="String(gradingChat()?.['id'] || '') === String(ch['id'])"
                                    >
                                      <button
                                        type="button"
                                        class="grading-hist-select"
                                        [disabled]="gradingChatBusy()"
                                        [attr.aria-current]="String(gradingChat()?.['id'] || '') === String(ch['id']) ? 'true' : null"
                                        (click)="selectGradingChat(ch)"
                                      >
                                        <span class="grading-hist-title">{{ gradingChatLabel(ch) }}</span>
                                        <span class="grading-hist-meta muted">{{ gradingChatMeta(ch) }}</span>
                                      </button>
                                      @if (confirmDeleteGradingChatId() === String(ch['id'])) {
                                        <div class="row grading-hist-del-confirm">
                                          <button
                                            type="button"
                                            class="danger sm tiny-btn"
                                            [disabled]="gradingChatBusy()"
                                            (click)="deleteGradingChat(String(ch['id']))"
                                          >
                                            {{ deletingGradingChatId() === String(ch['id']) ? '…' : 'Del' }}
                                          </button>
                                          <button
                                            type="button"
                                            class="ghost sm tiny-btn"
                                            [disabled]="deletingGradingChatId() !== ''"
                                            (click)="confirmDeleteGradingChatId.set('')"
                                          >
                                            ✕
                                          </button>
                                        </div>
                                      } @else {
                                        <button
                                          type="button"
                                          class="ghost sm grading-hist-del"
                                          [disabled]="gradingChatBusy()"
                                          (click)="confirmDeleteGradingChatId.set(String(ch['id']))"
                                          aria-label="Delete chat"
                                          title="Delete chat"
                                        >
                                          ×
                                        </button>
                                      }
                                    </div>
                                  }
                                </div>
                              }
                            </div>
                          }
                        </div>

                        <div class="row nowrap chat-bar-actions">
                          @if (gradingChat(); as gch) {
                            <lk-export-menu kind="chat" [entityId]="String(gch['id'])" [compact]="true" />
                          }
                          <button
                            type="button"
                            class="sm new-chat-btn"
                            [disabled]="gradingChatBusy()"
                            (click)="startNewGradingChat()"
                            title="Start a new chat session on this dossier"
                          >
                            {{ creatingGradingChat() ? 'Starting…' : '+ New chat' }}
                          </button>
                        </div>
                      </div>

                      @if (chatSelection()) {
                        <div class="sel-ctx-bar row between">
                          <span class="chip sel-ctx-chip" [title]="chatSelection()">
                            <span class="sel-ctx-txt">Selection: “{{ chatSelection().length > 56 ? chatSelection().slice(0, 55) + '…' : chatSelection() }}”</span>
                            <button
                              type="button"
                              class="chip-x"
                              (click)="chatSelection.set('')"
                              aria-label="Remove attached passage"
                              title="Remove attached passage"
                            >
                              ×
                            </button>
                          </span>
                        </div>
                      }

                      <div class="chat-panel-box">
                        <lk-chat-panel
                          mode="manuscript"
                          [chat]="gradingChat()"
                          [selectedModel]="chatModel()"
                          [smallModel]="chatSmallModel()"
                          [thinking]="chatThinking()"
                          [stance]="chatStance()"
                          [propose]="chatPropose()"
                          [fullSource]="chatFullSource()"
                          [searchLibrary]="chatSearchLibrary()"
                          [libraryCollections]="chatLibraryCollections()"
                          [librarySources]="chatLibrarySources()"
                          [sending]="chatSending()"
                          [contextChips]="chatContextChips()"
                          [linkedRefs]="chatLinkedRefs()"
                          [selection]="chatSelection()"
                          [currentPage]="activeDoc() && Number(activeDoc()!['pages'] || 0) > 0 ? viewerPage() : null"
                          [totalPages]="activeDoc() ? Number(activeDoc()!['pages'] || 0) : 0"
                          [pageLabels]="activeDocPageLabels()"
                          [annotations]="annotations()"
                          [includeCurrentPage]="chatIncludeCurrentPage()"
                          [contextPages]="activeChatContextPages()"
                          [includeAnnotations]="chatIncludeAnnotations()"
                          [selectedAnnotationIds]="chatSelectedAnnotationIds()"
                          emptyHint="Ask about this dossier and its attached materials (enable Allow annotations or Search library in chat options)."
                          (modelChange)="onChatModelChange($event)"
                          (smallModelChange)="onChatSmallModelChange($event)"
                          (thinkingChange)="onChatThinkingChange($event)"
                          (stanceChange)="chatStance.set($event)"
                          (proposeChange)="chatPropose.set($event)"
                          (fullSourceChange)="chatFullSource.set($event)"
                          (searchLibraryChange)="onChatSearchLibraryChange($event)"
                          (libraryScopeChange)="onChatLibraryScopeChange($event)"
                          (linkedRefsChange)="onChatLinkedRefsChange($event)"
                          (includeCurrentPageChange)="onChatIncludeCurrentPageChange($event)"
                          (contextPagesChange)="onChatContextPagesChange($event)"
                          (includeAnnotationsChange)="onChatIncludeAnnotationsChange($event)"
                          (selectedAnnotationIdsChange)="chatSelectedAnnotationIds.set($event)"
                          (chatUpdated)="onGradingChatUpdated($event)"
                          (selectionConsumed)="chatSelection.set('')"
                          (send)="sendGradingChatTurn($event)"
                          (stop)="stopGradingChat()"
                        />
                      </div>
                    </div>
                  }
                </div>
              </aside>
            }
          </div>

          @if (editingFinding(); as ef) {
            <div class="note-modal-backdrop" (click)="cancelEditFindingNote()">
              <section
                class="note-modal-card"
                role="dialog"
                aria-modal="true"
                aria-label="Edit review note"
                lkFocusTrap
                [trapEscape]="true"
                (escapeClose)="cancelEditFindingNote()"
                (click)="$event.stopPropagation()"
              >
                <header class="row between note-modal-head">
                  <div class="row">
                    <strong>Edit Review Note</strong>
                    <span class="chip">{{ categoryLabel(ef['category']) }}</span>
                    <span class="chip mono">{{ ef['verdict_kind'] }}</span>
                    @if (findingPage(ef) || findingLine(ef)) {
                      <span class="chip mono">{{ findingPage(ef) ? formatFindingPage(ef) : 'l. ' + findingLine(ef) }}</span>
                    }
                  </div>
                  <button type="button" class="ghost sm" (click)="cancelEditFindingNote()" aria-label="Close">✕</button>
                </header>

                @if (ef['ai_comment'] || findingQuotes(ef).length > 0) {
                  <div class="note-modal-context">
                    @if (ef['ai_comment']) {
                      <div class="prose-xs">{{ ef['ai_comment'] }}</div>
                    }
                    @for (ex of findingQuotes(ef); track $index) {
                      <div class="quote-snippet">
                        <span class="tiny-meta muted">{{ ex.label }}:</span> “{{ ex.text }}”
                      </div>
                    }
                  </div>
                }

                <form class="stack" (ngSubmit)="saveFindingNote(String(ef['id']), String(ef['check_state'] || 'unchecked'))">
                  <textarea
                    class="note-modal-ta"
                    [(ngModel)]="editingFindingNote"
                    (ngModelChange)="confirmDiscardFindingNote.set(false)"
                    name="efNoteModal"
                    rows="8"
                    placeholder="Write your review note… (Cmd/Ctrl+Enter to save)"
                    aria-label="Review note"
                    data-autofocus
                    (keydown)="onFindingNoteKeydown($event, ef)"
                  ></textarea>

                  @if (confirmDiscardFindingNote()) {
                    <div class="alert warn row between">
                      <span>You have unsaved changes to this note.</span>
                      <div class="row">
                        <button type="button" class="ghost sm" (click)="confirmDiscardFindingNote.set(false)">Keep editing</button>
                        <button type="button" class="danger sm" (click)="discardFindingNoteEdits()">Discard changes</button>
                      </div>
                    </div>
                  }

                  <footer class="row between note-modal-foot">
                    <span class="muted tiny-meta">
                      @if (ef['check_state'] === 'unchecked' || ef['check_state'] === 'expired') {
                        Save keeps current status, or use Save &amp; Confirm ✓ to include in the student report.
                      } @else {
                        Cmd/Ctrl+Enter to save · Esc to cancel
                      }
                    </span>
                    <div class="row">
                      <button type="button" class="ghost sm" [disabled]="savingFindingNote()" (click)="cancelEditFindingNote()">Cancel</button>
                      <button type="submit" [class]="(ef['owner'] !== 'human' || ef['check_state'] !== 'checked') ? 'sm' : 'primary sm'" [disabled]="savingFindingNote()">
                        {{ savingFindingNote() ? 'Saving…' : 'Save note' }}
                      </button>
                      @if (ef['owner'] !== 'human' || ef['check_state'] !== 'checked') {
                        <button
                          type="button"
                          class="primary sm"
                          [disabled]="savingFindingNote()"
                          (click)="saveAndConfirmFindingNote(String(ef['id']))"
                        >
                          Save &amp; Confirm ✓
                        </button>
                      }
                    </div>
                  </footer>
                </form>
              </section>
            </div>
          }
        } @else {
          <div class="page-wrap">
            <div class="empty">
              @if (loading()) {
                Loading dossier…
              } @else {
                Dossier not found. <button type="button" class="link-btn" (click)="backToDossiers()">Return to Dossiers</button>
              }
            </div>
          </div>
        }
      </div>
    }
  `,
  styles: [`
    :host { display: block; height: 100%; }
    .page-head { margin-bottom: 1.1rem; align-items: flex-start; }
    .page-head h1 { margin-bottom: 0.15rem; }
    .sub-line { margin: 0; font-size: 0.88rem; }
    .sub-meta { font-size: 0.78rem; margin-top: 0.2rem; display: flex; align-items: center; gap: 0.35rem; flex-wrap: wrap; }
    .sub-hint { font-size: 0.82rem; }
    .mb-0 { margin-bottom: 0; }
    .mb-xs { margin-bottom: 0.4rem; }
    .mb-sm { margin-bottom: 0.65rem; }
    .mt-xs { margin-top: 0.45rem; }
    .end { justify-content: flex-end; }
    .nowrap { flex-wrap: nowrap; }
    .stack-xs { display: flex; flex-direction: column; gap: 0.45rem; }
    .form-grid { display: flex; gap: 0.75rem; flex-wrap: wrap; }
    .field { display: flex; flex-direction: column; gap: 0.25rem; }
    .small-field { width: 140px; }
    .label { font-size: 0.78rem; font-weight: 600; color: var(--muted); }
    .upload-row { padding-top: 0.35rem; border-top: 1px solid var(--border); }
    .filter-strip { margin-bottom: 0.9rem; gap: 0.65rem; }
    .search-input { width: 260px; }
    .col-act { width: 1%; white-space: nowrap; text-align: right; }
    .title-link { font-size: 0.94rem; }
    .danger-text { color: var(--danger-fg); }
    .warn-chip { background: var(--warn-bg); color: var(--warn-fg); border-color: var(--warn-fg); }
    .ok-chip { background: var(--ok-bg); color: var(--ok-fg); border-color: var(--ok-fg); }
    .danger-chip { background: var(--danger-bg); color: var(--danger-fg); border-color: var(--danger); }
    .crit-chips { display: flex; flex-direction: column; gap: 0.3rem; margin-top: 0.45rem; font-size: 0.85rem; }
    .crit-editor-row { gap: 0.4rem; }
    .delete-confirm-inline { display: flex; flex-direction: column; align-items: flex-end; gap: 0.3rem; max-width: 280px; white-space: normal; text-align: right; }
    .self-end { align-self: flex-end; }
    .warn-drawer { background: var(--warn-bg); color: var(--warn-fg); border-bottom-color: var(--warn-fg); }
    .inline-rubric-box { padding: 0.65rem; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface); }

    /* Workbench Split-Pane (compact single-row header) */
    .reader-shell { display: flex; flex-direction: column; height: 100%; overflow: hidden; }
    .reader-toolbar {
      flex: 0 0 auto;
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 0.28rem 0.5rem;
      padding: 0.26rem 0.65rem;
      min-height: 36px;
      background: var(--surface);
      border-bottom: 1px solid var(--border);
    }
    .tb-left {
      display: flex;
      align-items: center;
      gap: 0.36rem;
      min-width: 0;
      flex: 1 1 380px;
      overflow: hidden;
    }
    .tb-right {
      display: flex;
      align-items: center;
      gap: 0.35rem;
      flex: 0 0 auto;
      margin-left: auto;
    }
    .tb-back { padding: 0.14rem 0.4rem; flex: 0 0 auto; }
    .tb-title {
      font-weight: 620;
      font-size: 0.88rem;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      min-width: 72px;
      max-width: 210px;
      flex: 0 1 auto;
    }
    .tb-chip {
      padding: 0.08rem 0.42rem;
      font-size: 0.72rem;
      flex: 0 0 auto;
    }
    .tb-meta { font-size: 0.75rem; white-space: nowrap; flex: 0 0 auto; }
    .tb-follows {
      white-space: nowrap;
      flex: 0 1 auto;
      max-width: 110px;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .tb-sep {
      width: 1px;
      height: 18px;
      background: var(--border);
      flex: 0 0 auto;
      margin: 0 0.1rem;
    }
    .sub-link { font-size: 0.75rem; color: var(--accent); }
    .active-btn { background: var(--accent-soft); color: var(--accent); border-color: var(--accent); }
    .disabled { opacity: 0.55; pointer-events: none; }

    .attach-drawer {
      flex: 0 0 auto;
      padding: 0.55rem 0.9rem;
      background: var(--surface-2);
      border-bottom: 1px solid var(--border);
      gap: 0.5rem;
    }

    .reader-body { flex: 1 1 auto; min-height: 0; display: flex; overflow: hidden; }
    .reader-body.split-dragging { user-select: none; cursor: col-resize; }
    .reader-left {
      flex: 0 0 var(--reader-left-pct, 56%);
      min-width: 0;
      display: flex;
      flex-direction: column;
      min-height: 0;
      overflow: hidden;
      background: var(--bg);
    }
    .reader-left.full-width { flex: 1 1 100%; }
    .split-handle {
      position: relative;
      flex: 0 0 7px;
      width: 7px;
      cursor: col-resize;
      background: transparent;
      touch-action: none;
      user-select: none;
      display: flex;
      align-items: center;
      justify-content: center;
      z-index: 5;
    }
    .split-handle::before {
      content: '';
      width: 1px;
      height: 100%;
      background: var(--border);
      transition: width 100ms ease, background-color 100ms ease;
    }
    .split-handle:hover::before,
    .split-handle:focus-visible::before,
    .split-handle.active::before {
      width: 3px;
      background: var(--accent);
    }
    .doc-strip {
      flex: 1 1 auto;
      min-width: 108px;
      gap: 0.3rem;
      overflow-x: auto;
      flex-wrap: nowrap;
      scrollbar-width: none;
    }
    .doc-strip::-webkit-scrollbar { display: none; }
    .doc-tabs { gap: 0.3rem; flex-wrap: nowrap; }
    .doc-pill {
      min-height: 24px;
      padding: 0.1rem 0.5rem;
      font-size: 0.75rem;
      flex: 0 0 auto;
    }
    .empty-doc { padding: 2rem; margin: auto; max-width: 480px; }

    .reader-right {
      flex: 1 1 0%;
      min-width: 0;
      display: flex;
      flex-direction: column;
      min-height: 0;
      background: var(--surface);
      overflow: hidden;
    }
    .panel-head {
      flex: 0 0 auto;
      display: flex;
      align-items: center;
      justify-content: space-between;
      border-bottom: 1px solid var(--border);
      background: var(--surface-2);
      padding-right: 0.4rem;
      gap: 0.25rem;
      flex-wrap: nowrap;
    }
    .panel-tabs {
      flex: 1 1 auto;
      min-width: 0;
      display: flex;
      align-items: center;
      padding: 0 0.3rem;
      gap: 1px;
      overflow-x: auto;
      scrollbar-width: none;
    }
    .panel-tabs::-webkit-scrollbar { display: none; }
    .panel-tabs button {
      border: 0;
      border-bottom: 2px solid transparent;
      border-radius: 0;
      background: transparent;
      color: var(--muted);
      min-height: 36px;
      padding: 0.35rem 0.44rem;
      font-size: 0.78rem;
      font-weight: 550;
      white-space: nowrap;
      flex: 0 0 auto;
    }
    @media (max-width: 1380px) {
      .panel-tabs button { padding: 0.32rem 0.34rem; font-size: 0.74rem; }
      .panel-check-btn { padding: 0.12rem 0.42rem; font-size: 0.74rem; }
    }
    .panel-tabs button:hover { color: var(--text); background: transparent; }
    .panel-tabs button:focus-visible { outline-offset: -2px; }
    .panel-tabs button.active { color: var(--accent); border-bottom-color: var(--accent); }
    .panel-check-anchor { position: relative; flex: 0 0 auto; }
    .panel-check-btn { white-space: nowrap; font-size: 0.78rem; }
    .check-pop {
      position: absolute;
      right: 0;
      top: calc(100% + 4px);
      z-index: 46;
      width: min(248px, calc(100vw - 24px));
      max-height: calc(100vh - 140px);
      overflow-y: auto;
      background: var(--surface);
      border: 1px solid var(--border-strong);
      border-radius: var(--radius);
      box-shadow: var(--shadow-md);
      padding: 0.6rem;
      display: flex;
      flex-direction: column;
      gap: 0.45rem;
    }
    .check-pop-hint { margin: 0; }
    .overview-check-hint { margin: 0; }
    .check-pop-list { display: flex; flex-direction: column; gap: 0.32rem; }
    .check-pop-list button { justify-content: flex-start; width: 100%; }
    .panel-body { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
    .panel-scroll { position: relative; flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 0.9rem 1rem 1.5rem; }
    .chat-tab-wrap { flex: 1 1 auto; min-height: 0; padding: 0.6rem; display: flex; flex-direction: column; gap: 0.45rem; }
    .grading-chat-bar { position: relative; flex: 0 0 auto; flex-wrap: nowrap; gap: 0.4rem; padding-bottom: 0.25rem; border-bottom: 1px solid var(--border); }
    .chat-bar-actions { gap: 0.3rem; flex: 0 0 auto; }
    .new-chat-btn { flex: 0 0 auto; }
    .sel-ctx-bar { flex: 0 0 auto; }
    .sel-ctx-chip { display: inline-flex; align-items: center; gap: 0.35rem; max-width: 100%; background: var(--accent-soft); color: var(--accent); border-color: transparent; }
    .sel-ctx-txt { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .chip-x { border: 0; background: transparent; color: inherit; min-height: 0; padding: 0 0.15rem; font-size: 0.9rem; line-height: 1; }
    .grading-hist-anchor { position: static; min-width: 0; flex: 1 1 auto; }
    .grading-hist-btn { max-width: 100%; justify-content: flex-start; gap: 0.35rem; font-size: 0.8rem; }
    .grading-hist-lbl { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 240px; font-weight: 560; }
    .grading-hist-pop {
      position: absolute;
      left: 0;
      top: calc(100% + 4px);
      z-index: 45;
      width: min(330px, 100%);
      max-height: 320px;
      display: flex;
      flex-direction: column;
      background: var(--surface);
      border: 1px solid var(--border-strong);
      border-radius: var(--radius);
      box-shadow: var(--shadow-md);
      overflow: hidden;
    }
    .grading-hist-head { padding: 0.45rem 0.6rem; border-bottom: 1px solid var(--border); background: var(--surface-2); }
    .pop-title { font-size: 0.8rem; font-weight: 600; color: var(--text); }
    .grading-hist-empty { padding: 0.75rem; font-size: 0.82rem; text-align: center; }
    .grading-hist-list { overflow-y: auto; padding: 0.3rem; display: flex; flex-direction: column; gap: 2px; }
    .grading-hist-item { display: flex; align-items: center; gap: 0.2rem; border-radius: var(--radius-sm); border: 1px solid transparent; padding: 0.08rem 0.16rem 0.08rem 0.08rem; }
    .grading-hist-item:hover { background: var(--hover); }
    .grading-hist-item.active { background: var(--accent-soft); border-color: var(--border); }
    .grading-hist-select { flex: 1 1 auto; min-width: 0; min-height: 0; display: flex; flex-direction: column; align-items: flex-start; gap: 0.1rem; padding: 0.3rem 0.4rem; border: 0; background: transparent; text-align: left; white-space: normal; }
    .grading-hist-select:hover { background: transparent; }
    .grading-hist-title { font-size: 0.82rem; font-weight: 560; color: var(--text); width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .grading-hist-item.active .grading-hist-title { color: var(--accent); }
    .grading-hist-meta { font-size: 0.71rem; }
    .grading-hist-del { flex: 0 0 auto; min-width: 22px; min-height: 22px; padding: 0; font-size: 0.9rem; color: var(--muted); }
    .grading-hist-item:hover .grading-hist-del, .grading-hist-del:focus-visible { color: var(--text); }
    .grading-hist-del:hover { color: var(--danger-fg); background: var(--danger-bg); }
    .grading-hist-del-confirm { gap: 2px; flex: 0 0 auto; }
    .tiny-btn { min-height: 22px; padding: 0.08rem 0.36rem; font-size: 0.72rem; }
    .chat-panel-box { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; }

    .sub-card {
      padding: 0.8rem 0.9rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--bg);
    }
    .check-grid { display: flex; flex-wrap: wrap; gap: 0.4rem; }
    .stat-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0.5rem; }
    .stat-box {
      padding: 0.55rem 0.7rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface);
      display: flex;
      flex-direction: column;
    }
    .stat-num { font-size: 1.1rem; font-weight: 650; font-family: var(--font-mono); }
    .att-row { padding: 0.3rem 0; border-top: 1px solid var(--border); }
    .att-row:first-child { border-top: 0; }

    .tiny-note { font-size: 0.8rem; }
    .tiny-meta { font-size: 0.74rem; }
    .tiny-link { font-size: 0.78rem; color: var(--accent); }
    .prose-xs { font-family: var(--font-read); font-size: 0.86rem; line-height: 1.48; }
    .sm-select { min-height: 28px; font-size: 0.8rem; padding: 0 0.45rem; }
    .small-in { width: 120px; min-height: 28px; font-size: 0.82rem; }
    .page-in { width: 62px; min-height: 28px; font-size: 0.82rem; }
    .full-in { width: 100%; min-height: 28px; font-size: 0.82rem; }
    .cit-search { width: 140px; min-height: 28px; font-size: 0.8rem; }

    .preset-row { gap: 0.35rem; }
    .cit-card, .finding-card {
      padding: 0.65rem 0.75rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface);
      display: flex;
      flex-direction: column;
      gap: 0.35rem;
    }
    .cit-check-lbl { cursor: pointer; gap: 0.4rem; }
    .cit-check-disabled { cursor: not-allowed; opacity: 0.72; }
    .cit-check-disabled input:disabled { pointer-events: none; }
    .upload-strip {
      padding: 0.6rem 0.85rem;
      border-style: dashed;
      border-width: 1.5px;
      transition: border-color 120ms ease, background-color 120ms ease;
    }
    .upload-strip.drag-over, .cit-drop-bar.drag-over {
      border-color: var(--accent);
      background: var(--accent-soft);
    }
    .upload-main { gap: 0.65rem; flex-wrap: wrap; }
    .upload-lead { gap: 0.6rem; min-width: 220px; }
    .upload-opts { gap: 0.45rem; flex-wrap: wrap; }
    .upload-opts .sm-select { max-width: min(220px, 100%); }
    .quick-draft-in { width: 92px; min-height: 28px; font-size: 0.8rem; }
    .drop-hint { font-size: 0.84rem; }
    .alert-link { font-size: 0.8rem; color: inherit; text-decoration: underline; }
    .ml-xs { margin-left: 0.4rem; }
    .cit-drop-bar { border-style: dashed; padding: 0.55rem 0.75rem; }
    .page-anchor-box { padding-top: 0.4rem; border-top: 1px solid var(--border); }
    .page-anchor-row { gap: 0.35rem; flex-wrap: wrap; align-items: center; }
    .check-inline { display: inline-flex; align-items: center; gap: 0.3rem; cursor: pointer; }
    .upload-ref-btn { position: relative; font-size: 0.76rem; color: var(--accent); }
    .finding-note-box {
      padding: 0.35rem 0.55rem;
      background: var(--surface-2);
      border-radius: var(--radius-sm);
      font-size: 0.82rem;
    }
    .human-note {
      padding: 0.35rem 0.55rem;
      background: var(--ok-bg);
      color: var(--ok-fg);
      border-radius: var(--radius-sm);
      font-size: 0.83rem;
    }
    .quote-snippet {
      padding: 0.42rem 0.6rem;
      border: 0;
      border-left: 2px solid var(--border-strong);
      border-radius: 0 4px 4px 0;
      background: var(--surface-2);
      font-family: var(--font-read);
      font-size: 0.82rem;
      display: flex;
      flex-direction: column;
      gap: 0.18rem;
      text-align: left;
      white-space: normal;
      width: 100%;
    }
    .quote-jump-btn {
      cursor: pointer;
      color: var(--text);
      min-height: 0;
      font-weight: 400;
      transition: border-color 110ms ease, background-color 110ms ease;
    }
    .quote-jump-btn:hover, .quote-jump-btn:focus-visible {
      border-left-color: var(--accent);
      background: var(--hover);
    }
    .quote-snippet-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;
      width: 100%;
      font-family: var(--font-ui);
    }
    .quote-jump-hint {
      font-size: 0.72rem;
      font-weight: 550;
      color: var(--accent);
      opacity: 0.85;
    }
    .quote-jump-btn:hover .quote-jump-hint { opacity: 1; text-decoration: underline; }
    .quote-snippet-body { display: block; line-height: 1.44; }

    .note-modal-backdrop {
      position: fixed;
      inset: 0;
      z-index: 90;
      background: var(--backdrop, rgba(36, 27, 21, 0.42));
      backdrop-filter: blur(2px);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 1.25rem;
    }
    .note-modal-card {
      width: min(640px, 94vw);
      max-height: 86vh;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 0.75rem;
      padding: 1rem 1.15rem;
      background: var(--surface);
      border: 1px solid var(--border-strong);
      border-radius: var(--radius);
      box-shadow: 0 22px 54px rgba(0, 0, 0, 0.28);
    }
    .note-modal-head {
      padding-bottom: 0.55rem;
      border-bottom: 1px solid var(--border);
    }
    .note-modal-context {
      display: flex;
      flex-direction: column;
      gap: 0.45rem;
      max-height: 150px;
      overflow-y: auto;
      padding: 0.55rem 0.65rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--bg);
    }
    .note-modal-ta {
      width: 100%;
      min-height: 170px;
      resize: vertical;
      font-family: var(--font-read);
      font-size: 0.92rem;
      line-height: 1.55;
      padding: 0.65rem 0.75rem;
    }
    .note-modal-foot {
      flex-wrap: wrap;
      gap: 0.5rem;
      padding-top: 0.25rem;
    }
    .filter-pills { gap: 0.25rem; }
    .rubric-row {
      padding: 0.55rem 0.65rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface);
      display: flex;
      flex-direction: column;
      gap: 0.35rem;
    }

    @media (max-width: 960px) {
      .reader-body { flex-direction: column; }
      .reader-left, .reader-right { flex: 1 1 50%; }
      .split-handle { display: none; }
      .reader-right { border-left: 0; border-top: 1px solid var(--border); }
    }
  `],
})
export class GradingComponent {
  private readonly api = inject(ApiService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly events = inject(EventsService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);
  readonly ws = inject(WorkspaceStateService);
  readonly cite = inject(CiteModalService);

  readonly String = String;
  readonly Number = Number;
  readonly Math = Math;
  readonly splitMinPct = READER_SPLIT_MIN_PCT;
  readonly splitMaxPct = READER_SPLIT_MAX_PCT;

  private readonly paramMap = toSignal(this.route.paramMap);
  private readonly urlSegs = toSignal(this.route.url);

  readonly isRubricsRoute = computed(() => (this.urlSegs() ?? []).some((s) => s.path === 'rubrics'));
  readonly activeSlug = computed(() => (this.isRubricsRoute() ? '' : (this.paramMap()?.get('slug') ?? '')));

  readonly rubricFormCard = viewChild<ElementRef<HTMLElement>>('rubricFormCard');
  readonly readerBodyEl = viewChild<ElementRef<HTMLElement>>('readerBodyEl');
  readonly quickRubricSelect = viewChild<ElementRef<HTMLSelectElement>>('quickRubricSelect');

  // List & Rubric state
  readonly dossiers = signal<Record<string, unknown>[]>([]);
  readonly rubrics = signal<Record<string, unknown>[]>([]);
  readonly loading = signal(false);
  readonly listLoading = signal(true);
  readonly listLoadedOnce = signal(false);
  readonly listError = signal('');
  readonly rubricsError = signal('');
  readonly saving = signal(false);
  readonly searchQuery = signal('');
  readonly typeFilter = signal<'all' | DocType>('all');
  readonly gradeFilter = signal<GradeStatusFilter>('all');
  readonly createOpen = signal(false);

  newTitle = '';
  newDocType: DocType = 'expose';
  newDraftLabel = '';
  newRubricId = '';
  newFollowsId = '';
  newBodyFile: File | null = null;

  // Quick drag-and-drop dossier upload strip state
  quickDocType: Exclude<DocType, 'artifacts'> = (() => {
    const saved = readStoredPreference(LAST_DOCTYPE_KEY);
    return saved === 'expose' || saved === 'thesis' || saved === 'manuscript' || saved === 'other'
      ? saved
      : 'expose';
  })();
  readonly quickRubricId = signal(readStoredPreference(LAST_RUBRIC_KEY));
  quickDraftLabel = '';
  readonly dossierDragOver = signal(false);
  private dossierDragDepth = 0;
  readonly batchUploading = signal(false);
  readonly batchUploadStatus = signal('');
  readonly dossierUploadSummary = signal<{
    created: Array<{ title: string; slug: string }>;
    failures: Array<{ filename: string; reason: string }>;
  } | null>(null);

  // Rubric editor & inline delete confirmations
  readonly rubricFormOpen = signal(false);
  readonly confirmDeleteRubricId = signal('');
  readonly confirmDeleteDossierSlug = signal('');
  readonly deletingDossierSlug = signal('');
  readonly confirmDeleteAttId = signal('');
  readonly deletingAttId = signal('');
  readonly confirmDeleteFindingId = signal('');
  readonly deletingFindingId = signal('');
  readonly pendingPresetCollision = signal('');
  readonly rubricFormCollision = signal<Record<string, unknown> | null>(null);
  readonly confirmSaveInUseRubric = signal(false);
  readonly rubricFormError = signal('');
  editingRubricSlug = '';
  editingRubricId = '';
  private editingRubricOrigScale = '';
  private editingRubricOrigKeys = '';
  rbTitle = '';
  rbScaleText = '1.0, 1.3, 1.7, 2.0, 2.3, 2.7, 3.0, 3.3, 3.7, 4.0, 5.0';
  rbCriteriaText = '';
  rbCriteriaRows: RubricCriterionRow[] = [{ key: '', label: '', description: '' }];

  // Inline rubric creator on Grade tab
  readonly inlineRubricOpen = signal(false);
  inlineRbTitle = '';
  inlineRbScale = '1.0, 1.3, 1.7, 2.0, 2.3, 2.7, 3.0, 3.3, 3.7, 4.0, 5.0';
  inlineRbRows: RubricCriterionRow[] = [{ key: '', label: '', description: '' }];

  // Workbench state
  readonly dossierData = signal<Record<string, unknown> | null>(null);
  readonly citationsData = signal<Record<string, unknown> | null>(null);
  readonly panelOpen = signal(true);
  readonly leftPanePct = signal<number>(readSplitPct(GRADING_SPLIT_STORAGE_KEY, GRADING_SPLIT_DEFAULT_PCT));
  readonly splitDragging = signal(false);
  private splitCleanup: (() => void) | null = null;
  readonly tab = signal<WorkbenchTab>('overview');
  readonly activeDocId = signal('');
  readonly annotations = signal<Record<string, unknown>[]>([]);
  readonly commentedAnnotationsCount = computed(() =>
    this.annotations().reduce((n, a) => n + (hasAnnotationComment(a) ? 1 : 0), 0),
  );
  readonly viewerJump = signal<SourceJumpTarget | null>(null);
  readonly viewerRefreshTick = signal(0);
  readonly viewerRemountTick = signal(0);
  readonly viewerPage = signal(1);
  readonly uploadingBody = signal(false);
  readonly confirmReplaceBody = signal(false);
  readonly pendingReplaceFile = signal<File | null>(null);
  readonly uploadingAtt = signal(false);
  readonly attachBarOpen = signal(false);
  attachKind = 'transcript';
  attachTitle = '';

  // Dossier meta & grade drafts
  metaTitle = '';
  metaDocType: DocType = 'manuscript';
  metaDraftLabel = '';
  metaFollowsId = '';
  metaPageOffsetActive = false;
  metaPdfAnchor = 1;
  metaRefAnchor = 1;
  overallGradeDraft = '';
  overallCommentDraft = '';
  readonly metaDirty = signal(false);
  readonly gradeDirty = signal(false);
  private hydratedDossierSlug = '';
  readonly selectedRubricId = signal('');
  private readonly markDrafts = signal<Record<string, string>>({});
  private readonly commentDrafts = signal<Record<string, string>>({});
  private readonly savingCriteria = signal<Set<string>>(new Set());
  private readonly markSaveSeq: Record<string, number> = {};

  // Citations tab
  readonly citBusy = signal(false);
  readonly scanVerifyBusy = signal(false);
  readonly checkStarting = signal(false);
  readonly verifyingCitations = signal(false);
  readonly citView = signal<CitationViewMode>('refs');
  readonly citFilter = signal('');
  readonly selectedCitationIds = signal<Set<string>>(new Set());
  readonly citDragOver = signal(false);
  private citDragDepth = 0;
  readonly citUploadingPapers = signal(false);
  readonly citUploadStatus = signal('');
  readonly presetSection = signal('');
  readonly dismissedMismatchIds = signal<Set<string>>(new Set());
  readonly dismissingMismatchId = signal('');

  // Findings tab
  readonly findingFilter = signal<FindingCategory>('all');
  readonly commentFormOpen = signal(false);
  readonly reviewNoteTextarea = viewChild<ElementRef<HTMLTextAreaElement>>('reviewNoteTextarea');
  readonly commentSaving = signal(false);
  newCommentCategory: Exclude<FindingCategory, 'all'> = 'quality';
  newCommentVerdict = 'note';
  newCommentPage: number | null = null;
  newCommentLine: number | null = null;
  newCommentSourceId = '';
  newCommentSourceLabel = '';
  newCommentQuote = '';
  newCommentText = '';
  readonly editingFindingId = signal('');
  readonly savingFindingNote = signal(false);
  editingFindingNote = '';

  // Chat tab
  readonly checkMenuOpen = signal(false);
  readonly gradingChats = signal<Record<string, unknown>[]>([]);
  readonly gradingChat = signal<Record<string, unknown> | null>(null);
  readonly gradingHistoryOpen = signal(false);
  readonly creatingGradingChat = signal(false);
  readonly deletingGradingChatId = signal('');
  readonly confirmDeleteGradingChatId = signal('');
  readonly chatModel = signal('');
  readonly chatSmallModel = signal('');
  readonly chatThinking = signal('');
  readonly chatLinkedRefs = signal<string[]>([]);
  readonly chatSearchLibrary = signal(false);
  readonly chatLibraryCollections = signal<string[]>([]);
  readonly chatLibrarySources = signal<string[]>([]);
  readonly chatStance = signal('discuss');
  readonly chatPropose = signal(false);
  readonly chatFullSource = signal(false);
  readonly chatIncludeCurrentPage = signal(false);
  readonly chatContextPagesByDoc = signal<Record<string, number[]>>({});
  readonly chatIncludeAnnotations = signal(true);
  readonly chatSelectedAnnotationIds = signal<string[] | null>(null);
  readonly chatSending = signal(false);
  readonly chatSelection = signal('');
  readonly gradingChatBusy = computed(() => {
    if (this.chatSending() || this.creatingGradingChat() || this.deletingGradingChatId() !== '') return true;
    const ch = this.gradingChat();
    if (!ch) return false;
    const cid = String(ch['id'] ?? '');
    return Boolean(ch['running']) || (cid !== '' && this.ws.activeChatIds().includes(cid));
  });

  private jumpSeq = 0;
  private dossierLoadSeq = 0;
  private citationsLoadSeq = 0;
  private citationPresetSeq = 0;
  private gradingChatSeq = 0;
  private gradingTurnSeq = 0;
  private pendingRestorePageSlug = '';
  private shouldRestoreLastDossier = false;
  private readonly ensureChatInFlight = new Map<string, Promise<void>>();

  readonly gradedDossiersCount = computed(
    () => this.dossiers().filter((d) => Boolean(String(d['overall_grade'] ?? '').trim())).length,
  );

  readonly filteredDossiers = computed(() => {
    const q = this.searchQuery().trim().toLowerCase();
    const tf = this.typeFilter();
    const gf = this.gradeFilter();
    return this.dossiers().filter((d) => {
      if (tf !== 'all' && String(d['doc_type'] ?? 'manuscript') !== tf) return false;
      const isGraded = Boolean(String(d['overall_grade'] ?? '').trim());
      if (gf === 'graded' && !isGraded) return false;
      if (gf === 'ungraded' && isGraded) return false;
      if (!q) return true;
      return `${d['title'] ?? ''} ${d['slug'] ?? ''} ${d['draft_label'] ?? ''}`.toLowerCase().includes(q);
    });
  });

  readonly otherDossiers = computed(() => {
    const curMsId = String(this.asRecord(this.dossierData()?.['manuscript'])['id'] ?? '');
    return this.dossiers().filter((d) => String(d['source_id'] ?? '') !== curMsId);
  });

  readonly nextUngradedDossier = computed(() => {
    const curSlug = this.activeSlug();
    if (!curSlug) return null;
    const ungraded = this.dossiers().filter(
      (d) => String(d['slug'] ?? '') !== curSlug && !String(d['overall_grade'] ?? '').trim(),
    );
    return ungraded[0] ?? null;
  });

  readonly editingRubricUsageCount = computed(() =>
    this.editingRubricId ? countRubricUsage(this.editingRubricId, this.dossiers()) : 0,
  );

  readonly attachments = computed(() => (this.dossierData()?.['attachments'] as Record<string, unknown>[] | undefined) ?? []);
  readonly findings = computed(() => (this.dossierData()?.['findings'] as Record<string, unknown>[] | undefined) ?? []);
  readonly rubricMarks = computed(() => (this.dossierData()?.['rubric_marks'] as Record<string, unknown>[] | undefined) ?? []);
  readonly followsInfo = computed(() => (this.dossierData()?.['follows'] as Record<string, unknown> | null | undefined) ?? null);

  readonly activeDoc = computed<Record<string, unknown> | null>(() => {
    const dd = this.dossierData();
    if (!dd) return null;
    const ms = dd['manuscript'] as Record<string, unknown> | null | undefined;
    const atts = this.attachments();
    const wanted = this.activeDocId();
    if (wanted) {
      if (ms && String(ms['id']) === wanted && Boolean(ms['has_body'])) return ms;
      const hit = atts.find((a) => String(a['id']) === wanted);
      if (hit) return hit;
    }
    if (ms && Boolean(ms['has_body'])) return ms;
    return atts[0] ?? null;
  });

  readonly citationSummary = computed<Record<string, unknown>>(() => {
    return (
      (this.citationsData()?.['summary'] as Record<string, unknown> | undefined) ??
      (this.dossierData()?.['citation_summary'] as Record<string, unknown> | undefined) ??
      {}
    );
  });
  readonly citationTotal = computed(() => Number(this.citationSummary()['total_occurrences'] ?? 0));
  readonly citationRefs = computed(() => (this.citationsData()?.['references'] as Record<string, unknown>[] | undefined) ?? []);
  readonly citationOccurrences = computed(() => (this.citationsData()?.['occurrences'] as Record<string, unknown>[] | undefined) ?? []);
  readonly selectedVerifiableIds = computed(() =>
    filterVerifiableCitationIds(this.selectedCitationIds(), this.citationOccurrences()),
  );
  readonly citationAnomalies = computed(() => (this.citationsData()?.['anomalies'] as Record<string, unknown>[] | undefined) ?? []);
  readonly citationSections = computed(() => ((this.citationSummary()['sections'] as string[] | undefined) ?? []));

  readonly filteredCitationRefs = computed(() => {
    const q = this.citFilter().trim().toLowerCase();
    if (!q) return this.citationRefs();
    return this.citationRefs().filter((r) => `${r['ref_key'] ?? ''} ${r['ref_text'] ?? ''} ${r['matched_title'] ?? ''}`.toLowerCase().includes(q));
  });

  readonly filteredCitationOccurrences = computed(() => {
    const q = this.citFilter().trim().toLowerCase();
    if (!q) return this.citationOccurrences();
    return this.citationOccurrences().filter((o) =>
      `${o['ref_key'] ?? ''} ${o['citing_text'] ?? ''} ${o['section'] ?? ''} ${o['matched_slug'] ?? ''}`.toLowerCase().includes(q),
    );
  });

  readonly filteredFindings = computed(() => {
    const ff = this.findingFilter();
    if (ff === 'all') return this.findings();
    return this.findings().filter((f) => String(f['category'] ?? '') === ff);
  });

  readonly confirmedFindingsCount = computed(
    () => this.findings().filter((f) => f['owner'] === 'human' && f['check_state'] === 'checked').length,
  );
  readonly openFindingsCount = computed(
    () => this.findings().filter((f) => f['check_state'] === 'unchecked' || f['check_state'] === 'expired').length,
  );

  readonly activeRubric = computed(() => {
    const id = this.selectedRubricId();
    if (!id) return null;
    return this.rubrics().find((r) => String(r['id']) === id || String(r['slug']) === id) ?? null;
  });

  readonly activeRubricCriteria = computed(() => {
    const rb = this.activeRubric();
    return rb ? this.rubricCriteria(rb) : [];
  });

  readonly activeRubricGradedCount = computed(() => {
    const validKeys = new Set(this.activeRubricCriteria().map((c) => c.key));
    if (validKeys.size === 0) return 0;
    const seen = new Set<string>();
    for (const m of this.rubricMarks()) {
      const k = String(m['criterion_key'] ?? '');
      if (validKeys.has(k) && String(m['mark'] ?? '').trim()) seen.add(k);
    }
    return seen.size;
  });

  readonly activeDocPageLabels = computed<string[]>(() => {
    const doc = this.activeDoc();
    const raw = doc?.['page_labels'];
    return Array.isArray(raw) ? (raw as unknown[]).map(String) : [];
  });

  readonly activeChatContextPages = computed<number[]>(() => {
    const doc = this.activeDoc();
    const did = String(doc?.['id'] ?? '');
    return did ? (this.chatContextPagesByDoc()[did] ?? []) : [];
  });

  readonly chatContextChips = computed(() => {
    const chips: string[] = [];
    const doc = this.activeDoc();
    if (doc) chips.push(`Viewing: ${String(doc['title'] || doc['slug'])}`);
    return chips;
  });

  constructor() {
    // Check whether we arrived on `/grading` from outside Grading mode (e.g. switching back from Research)
    // so we can restore the last open dossier (U7-26) without blocking clicks on "Dossiers" within Grading.
    const prevUrl = this.router.currentNavigation()?.previousNavigation?.finalUrl?.toString() ?? '';
    if (prevUrl.startsWith('/grading')) {
      this.shouldRestoreLastDossier = false;
      if (!this.isRubricsRoute() && !this.activeSlug()) {
        const s = readGradingSession();
        if (s.lastSlug) writeGradingSession({ ...s, lastSlug: '' });
      }
    } else if (!this.isRubricsRoute() && !this.activeSlug()) {
      this.shouldRestoreLastDossier = Boolean(readGradingSession().lastSlug);
    }

    effect(() => {
      const edId = this.editingFindingId();
      const list = this.findings();
      if (edId && !list.some((f) => String(f['id']) === edId)) {
        untracked(() => this.discardFindingNoteEdits());
      }
    });

    // Changes made before this page opened never skip its first load.
    const openedAt = this.events.revision();
    effect(() => {
      const rev = this.events.revision();
      const tables = untracked(() => this.events.lastTables());
      if (rev > openedAt && tables.length > 0 && tables.every((t) => t === 'chats' || t === 'jobs')) return;
      void this.loadLists();
      if (rev > 0) {
        const slug = untracked(() => this.activeSlug());
        if (slug) void this.loadDossier(slug, true);
      }
    });
    effect(() => {
      const slug = this.activeSlug();
      ++this.dossierLoadSeq;
      ++this.citationsLoadSeq;
      ++this.citationPresetSeq;
      ++this.gradingChatSeq;
      ++this.gradingTurnSeq;
      this.chatSending.set(false);
      this.chatModel.set('');
      this.chatSmallModel.set('');
      this.chatThinking.set('');
      this.chatStance.set('discuss');
      this.chatPropose.set(false);
      this.chatFullSource.set(false);
      this.chatLinkedRefs.set([]);
      this.chatSearchLibrary.set(false);
      this.chatLibraryCollections.set([]);
      this.chatLibrarySources.set([]);
      this.citBusy.set(false);
      this.scanVerifyBusy.set(false);
      this.checkStarting.set(false);
      this.verifyingCitations.set(false);
      this.confirmDeleteAttId.set('');
      this.confirmDeleteFindingId.set('');
      this.confirmReplaceBody.set(false);
      this.pendingReplaceFile.set(null);
      this.attachBarOpen.set(false);
      this.inlineRubricOpen.set(false);
      this.checkMenuOpen.set(false);
      // Reset all per-dossier transient UI state on dossier change (U7-5)
      this.commentFormOpen.set(false);
      this.commentSaving.set(false);
      this.newCommentCategory = 'quality';
      this.newCommentVerdict = 'note';
      this.newCommentPage = null;
      this.newCommentLine = null;
      this.newCommentSourceId = '';
      this.newCommentSourceLabel = '';
      this.newCommentQuote = '';
      this.newCommentText = '';
      this.editingFindingId.set('');
      this.editingFindingNote = '';
      this.chatSelection.set('');
      this.citFilter.set('');
      this.presetSection.set('');
      this.findingFilter.set('all');
      this.dismissedMismatchIds.set(new Set());
      this.dismissingMismatchId.set('');
      this.viewerJump.set(null);
      this.annotations.set([]);
      this.editingFindingId.set('');
      this.editingFindingNote = '';
      this.editingFindingOrigNote = '';
      this.confirmDiscardFindingNote.set(false);
      this.markDrafts.set({});
      this.commentDrafts.set({});
      this.savingCriteria.set(new Set());
      this.metaDirty.set(false);
      this.gradeDirty.set(false);
      this.hydratedDossierSlug = '';
      this.dossierData.set(null);
      this.citationsData.set(null);
      this.gradingChats.set([]);
      this.gradingChat.set(null);
      this.gradingHistoryOpen.set(false);
      this.creatingGradingChat.set(false);
      this.deletingGradingChatId.set('');
      this.confirmDeleteGradingChatId.set('');
      this.selectedCitationIds.set(new Set());
      if (!slug) {
        this.loading.set(false);
        return;
      }
      this.activeDocId.set('');
      // Restore saved tab & remember active dossier slug in sessionStorage (U7-26)
      const session = readGradingSession();
      const restoredTab = session.tabBySlug[slug] ?? 'overview';
      this.tab.set(restoredTab);
      this.pendingRestorePageSlug = (session.pageBySlug[slug] ?? 1) > 1 ? slug : '';
      writeGradingSession({
        ...session,
        lastSlug: slug,
        tabBySlug: { ...session.tabBySlug, [slug]: restoredTab },
      });
      void this.loadDossier(slug, false);
    });
    effect(() => {
      const doc = this.activeDoc();
      untracked(() => {
        if (!doc) this.annotations.set([]);
        this.chatSelectedAnnotationIds.set(null);
      });
    });
    this.destroyRef.onDestroy(() => this.stopSplitDrag());
    afterRenderEffect(() => {
      const el = this.quickRubricSelect()?.nativeElement;
      const rubrics = this.rubrics();
      const wanted = this.quickRubricId();
      if (!el) return;
      const valid = wanted && rubrics.some((r) => String(r['id'] ?? '') === wanted) ? wanted : '';
      if (el.value !== valid) el.value = valid;
    });
  }

  onSplitPointerDown(ev: PointerEvent): void {
    if (ev.button !== 0) return;
    const body = this.readerBodyEl()?.nativeElement;
    if (!body) return;
    this.stopSplitDrag();
    this.splitDragging.set(true);
    const pointerId = ev.pointerId;
    const prevUserSelect = typeof document !== 'undefined' ? document.body.style.userSelect : '';
    if (typeof document !== 'undefined') document.body.style.userSelect = 'none';
    let moved = false;
    const onMove = (me: PointerEvent) => {
      if (me.pointerId !== pointerId) return;
      const rect = body.getBoundingClientRect();
      if (rect.width <= 0) return;
      moved = true;
      me.preventDefault();
      const pct = ((me.clientX - rect.left) / rect.width) * 100;
      this.leftPanePct.set(clampSplitPct(pct, GRADING_SPLIT_DEFAULT_PCT));
    };
    const finish = () => {
      this.stopSplitDrag();
      if (moved) writeSplitPct(GRADING_SPLIT_STORAGE_KEY, this.leftPanePct());
    };
    const onUp = (ue: PointerEvent) => {
      if (ue.pointerId !== pointerId) return;
      finish();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('blur', finish);
    this.splitCleanup = () => {
      if (typeof document !== 'undefined') document.body.style.userSelect = prevUserSelect;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('blur', finish);
    };
  }

  onSplitKeydown(ev: KeyboardEvent): void {
    const step = ev.shiftKey ? 5 : 2;
    let next: number | null = null;
    if (ev.key === 'ArrowLeft') next = this.leftPanePct() - step;
    else if (ev.key === 'ArrowRight') next = this.leftPanePct() + step;
    else if (ev.key === 'Home') next = READER_SPLIT_MIN_PCT;
    else if (ev.key === 'End') next = READER_SPLIT_MAX_PCT;
    else if (ev.key === 'Enter' || ev.key === '0') next = GRADING_SPLIT_DEFAULT_PCT;
    if (next === null) return;
    ev.preventDefault();
    const clamped = clampSplitPct(next, GRADING_SPLIT_DEFAULT_PCT);
    this.leftPanePct.set(clamped);
    writeSplitPct(GRADING_SPLIT_STORAGE_KEY, clamped);
  }

  resetSplit(): void {
    this.leftPanePct.set(GRADING_SPLIT_DEFAULT_PCT);
    writeSplitPct(GRADING_SPLIT_STORAGE_KEY, GRADING_SPLIT_DEFAULT_PCT);
  }

  private stopSplitDrag(): void {
    this.splitDragging.set(false);
    if (this.splitCleanup) {
      this.splitCleanup();
      this.splitCleanup = null;
    }
  }

  @HostListener('window:beforeunload', ['$event'])
  onBeforeUnload(ev: BeforeUnloadEvent): void {
    if (!this.hasUnsavedChanges()) return;
    ev.preventDefault();
    ev.returnValue = '';
  }

  @HostListener('document:click')
  onDocumentClick(): void {
    if (this.checkMenuOpen()) this.checkMenuOpen.set(false);
    if (this.gradingHistoryOpen()) {
      this.gradingHistoryOpen.set(false);
      this.confirmDeleteGradingChatId.set('');
    }
  }

  @HostListener('document:keydown.escape', ['$event'])
  onDocumentEscape(ev?: Event): void {
    if (this.checkMenuOpen()) {
      ev?.stopPropagation();
      this.checkMenuOpen.set(false);
      return;
    }
    if (this.gradingHistoryOpen()) {
      ev?.stopPropagation();
      this.gradingHistoryOpen.set(false);
      this.confirmDeleteGradingChatId.set('');
    }
  }

  toggleCheckMenu(ev: Event): void {
    ev.stopPropagation();
    this.gradingHistoryOpen.set(false);
    this.confirmDeleteGradingChatId.set('');
    this.checkMenuOpen.set(!this.checkMenuOpen());
  }

  runCheckFromMenu(only: '' | 'quality' | 'results' | 'materials' | 'followup'): void {
    this.checkMenuOpen.set(false);
    void this.runCheck(only);
  }

  scanAndVerifyCitationsFromMenu(): void {
    this.checkMenuOpen.set(false);
    void this.scanAndVerifyCitations();
  }

  hasUnsavedChanges(): boolean {
    if (this.gradeDirty() || this.metaDirty()) return true;
    if (this.commentFormOpen() && this.newCommentText.trim().length > 0) return true;
    if (this.editingFindingId() && this.editingFindingNote.trim() !== this.editingFindingOrigNote.trim()) return true;
    for (const key of Object.keys(this.markDrafts())) {
      if (this.isCriterionDirty(key)) return true;
    }
    for (const key of Object.keys(this.commentDrafts())) {
      if (this.isCriterionDirty(key)) return true;
    }
    return false;
  }

  private confirmLeaveIfDirty(): boolean {
    if (!this.hasUnsavedChanges()) return true;
    if (typeof window === 'undefined' || typeof window.confirm !== 'function') return true;
    return window.confirm('You have unsaved grading changes (overall grade, notes, or comment). Leave without saving?');
  }

  markMetaDirty(): void {
    this.metaDirty.set(true);
  }

  markGradeDirty(): void {
    this.gradeDirty.set(true);
  }

  setActiveTab(next: WorkbenchTab): void {
    this.tab.set(next);
    const slug = this.activeSlug();
    if (slug) {
      const s = readGradingSession();
      writeGradingSession({
        ...s,
        lastSlug: slug,
        tabBySlug: { ...s.tabBySlug, [slug]: next },
      });
    }
  }

  onViewerPageChange(pg: number): void {
    this.viewerPage.set(pg);
    const slug = this.activeSlug();
    const doc = this.activeDoc();
    const msId = String(this.asRecord(this.dossierData()?.['manuscript'])['id'] ?? '');
    if (slug && doc && String(doc['id'] ?? '') === msId && pg >= 1) {
      const s = readGradingSession();
      if (s.pageBySlug[slug] !== pg) {
        writeGradingSession({
          ...s,
          lastSlug: slug,
          pageBySlug: { ...s.pageBySlug, [slug]: pg },
        });
      }
    }
  }

  viewerMountKey(doc: Record<string, unknown>): string {
    return `${String(doc['id'] ?? '')}:${this.viewerRemountTick()}:${String(doc['media_hashes_json'] ?? '')}`;
  }

  retryLoadLists(): void {
    this.listLoading.set(true);
    void this.loadLists();
  }

  async loadLists(): Promise<void> {
    if (!this.listLoadedOnce()) this.listLoading.set(true);
    try {
      const [dRes, rRes] = await Promise.all([
        this.api.client.GET('/api/dossiers').catch((err: unknown) => ({ data: undefined, error: err })),
        this.api.client.GET('/api/rubrics').catch((err: unknown) => ({ data: undefined, error: err })),
      ]);
      if (dRes.error) {
        this.listError.set(extractError(dRes.error, 'Could not load grading dossiers'));
      } else if (dRes.data) {
        this.listError.set('');
        const list = dRes.data as Record<string, unknown>[];
        this.dossiers.set(list);
        this.listLoadedOnce.set(true);
        // Restore last active dossier when returning to Grading from Research (U7-26)
        if (this.shouldRestoreLastDossier && !this.isRubricsRoute() && !this.activeSlug()) {
          this.shouldRestoreLastDossier = false;
          const savedSlug = readGradingSession().lastSlug;
          if (savedSlug && list.some((d) => String(d['slug'] ?? '') === savedSlug)) {
            void this.router.navigate(['/grading', savedSlug], { replaceUrl: true });
          }
        }
      }
      if (rRes.error) {
        this.rubricsError.set(extractError(rRes.error, 'Could not load rubrics'));
      } else if (rRes.data) {
        this.rubricsError.set('');
        const rlist = rRes.data as Record<string, unknown>[];
        this.rubrics.set(rlist);
        const curQuick = this.quickRubricId();
        if (curQuick && !rlist.some((r) => String(r['id'] ?? '') === curQuick)) {
          this.quickRubricId.set('');
          writeStoredPreference(LAST_RUBRIC_KEY, '');
        }
        this.listLoadedOnce.set(true);
      }
    } finally {
      this.listLoading.set(false);
    }
  }

  async loadDossier(ref: string, background = false): Promise<void> {
    const seq = ++this.dossierLoadSeq;
    if (!background) this.loading.set(true);
    try {
      const res = await this.api.client.GET('/api/dossiers/{ref}', { params: { path: { ref } } });
      if (seq !== this.dossierLoadSeq || this.activeSlug() !== ref) return;
      if (res.error) {
        if (!background) {
          this.dossierData.set(null);
          this.citationsData.set(null);
          this.toast.show(extractError(res.error, 'Could not load dossier'), 'error');
        }
        return;
      }
      if (res.data) {
        const dd = res.data as Record<string, unknown>;
        this.dossierData.set(dd);
        const ev = this.asRecord(dd['evaluation']);
        const ms = this.asRecord(dd['manuscript']);
        const fl = dd['follows'] && typeof dd['follows'] === 'object' ? (dd['follows'] as Record<string, unknown>) : null;
        const sameDossier = this.hydratedDossierSlug === ref;
        if (!sameDossier || !this.metaDirty()) {
          this.metaTitle = String(ev['title'] ?? ms['title'] ?? '');
          this.metaDocType = (String(ev['doc_type'] || 'manuscript') as DocType);
          this.metaDraftLabel = String(ev['draft_label'] ?? '');
          this.metaFollowsId = String(fl?.['id'] ?? ms['follows_source_id'] ?? '');
          const hasManualOffset = ms['page_offset'] !== null && ms['page_offset'] !== undefined;
          this.metaPageOffsetActive = hasManualOffset;
          const anchor = offsetToAnchorPair(hasManualOffset ? Number(ms['page_offset']) : null);
          this.metaPdfAnchor = anchor.pdfPage;
          this.metaRefAnchor = anchor.refPage;
          if (!sameDossier) this.metaDirty.set(false);
        }
        if (!sameDossier || !this.gradeDirty()) {
          this.overallGradeDraft = String(ev['overall_grade'] ?? '');
          this.overallCommentDraft = String(ev['overall_comment'] ?? '');
          if (!sameDossier) this.gradeDirty.set(false);
        }
        this.hydratedDossierSlug = ref;
        this.selectedRubricId.set(String(ev['rubric_id'] ?? ''));
        if (ms['has_body']) {
          void this.loadCitations(ref, String(ms['id'] ?? ''));
          if (this.pendingRestorePageSlug === ref) {
            this.pendingRestorePageSlug = '';
            const savedPage = readGradingSession().pageBySlug[ref] ?? 1;
            const maxPages = Number(ms['pages'] ?? 0);
            if (savedPage > 1 && maxPages >= savedPage) {
              this.viewerJump.set({ page: savedPage, seq: ++this.jumpSeq });
            }
          }
        } else {
          ++this.citationsLoadSeq;
          this.citationsData.set(null);
        }
        if (this.tab() === 'chat') {
          void this.ensureGradingChat();
        }
      }
    } finally {
      if (!background && seq === this.dossierLoadSeq) this.loading.set(false);
    }
  }

  private activeDossierRef(): string {
    const ms = this.asRecord(this.dossierData()?.['manuscript']);
    return String(ms['id'] || this.activeSlug());
  }

  async loadCitations(slug: string, apiRef = ''): Promise<void> {
    const seq = ++this.citationsLoadSeq;
    const ref = apiRef || this.activeDossierRef() || slug;
    const res = await this.api.client.GET('/api/dossiers/{ref}/citations', { params: { path: { ref } } });
    if (seq !== this.citationsLoadSeq || this.activeSlug() !== slug) return;
    if (res.data) {
      const d = res.data as Record<string, unknown>;
      this.citationsData.set(d);
      this.pruneSelectedCitations(d);
    }
  }

  private pruneSelectedCitations(data: Record<string, unknown>): void {
    const occs = (data['occurrences'] as Record<string, unknown>[] | undefined) ?? [];
    const valid = new Set(occs.filter((o) => isCitationVerifiable(o)).map((o) => String(o['id'])));
    this.selectedCitationIds.update((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (valid.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }

  // ==================== QUICK MULTI-FILE DOSSIER DROP ====================
  onQuickDocTypeChange(val: Exclude<DocType, 'artifacts'>): void {
    this.quickDocType = val;
    writeStoredPreference(LAST_DOCTYPE_KEY, val);
  }

  onQuickRubricChange(val: string): void {
    this.quickRubricId.set(val);
    writeStoredPreference(LAST_RUBRIC_KEY, val);
  }

  private hasFilesTransfer(ev: DragEvent): boolean {
    const types = ev.dataTransfer?.types;
    return Boolean(types && Array.from(types).includes('Files'));
  }

  onDossierDragEnter(ev: DragEvent): void {
    if (this.batchUploading() || !this.hasFilesTransfer(ev)) return;
    ev.preventDefault();
    this.dossierDragDepth += 1;
    this.dossierDragOver.set(true);
  }

  onDossierDragOver(ev: DragEvent): void {
    if (this.batchUploading() || !this.hasFilesTransfer(ev)) return;
    ev.preventDefault();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'copy';
    this.dossierDragOver.set(true);
  }

  onDossierDragLeave(ev: DragEvent): void {
    if (this.dossierDragDepth === 0) return;
    ev.preventDefault();
    this.dossierDragDepth = Math.max(0, this.dossierDragDepth - 1);
    if (this.dossierDragDepth === 0) this.dossierDragOver.set(false);
  }

  onDossierDrop(ev: DragEvent): void {
    if (!this.hasFilesTransfer(ev)) return;
    ev.preventDefault();
    this.dossierDragDepth = 0;
    this.dossierDragOver.set(false);
    if (this.batchUploading()) return;
    const files = Array.from(ev.dataTransfer?.files ?? []);
    if (files.length > 0) void this.uploadDossierFiles(files);
  }

  onNewDossierCardDragOver(ev: DragEvent): void {
    if (!this.hasFilesTransfer(ev)) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'copy';
  }

  onNewDossierCardDrop(ev: DragEvent): void {
    if (!this.hasFilesTransfer(ev)) return;
    ev.preventDefault();
    ev.stopPropagation();
    this.dossierDragDepth = 0;
    this.dossierDragOver.set(false);
    const file = ev.dataTransfer?.files?.[0] ?? null;
    if (!file) return;
    const lower = file.name.toLowerCase();
    if (!lower.endsWith('.pdf') && !lower.endsWith('.txt') && !lower.endsWith('.md')) {
      this.toast.show('Only .pdf, .txt, and .md files can be used as a manuscript file', 'error');
      return;
    }
    this.newBodyFile = file;
    if (!this.newTitle.trim()) this.newTitle = titleFromFilename(file.name);
  }

  onDossierFileSelect(ev: Event): void {
    const input = ev.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = '';
    if (files.length > 0) void this.uploadDossierFiles(files);
  }

  async uploadDossierFiles(files: File[]): Promise<void> {
    if (this.batchUploading() || files.length === 0) return;
    this.batchUploading.set(true);
    this.dossierUploadSummary.set(null);
    const created: Array<{ title: string; slug: string }> = [];
    const failures: Array<{ filename: string; reason: string }> = [];
    const wantedRubric = this.quickRubricId();
    const rubricId =
      wantedRubric && this.rubrics().some((r) => String(r['id'] ?? '') === wantedRubric)
        ? wantedRubric
        : null;
    try {
      for (let i = 0; i < files.length; i += 1) {
        const file = files[i];
        const lower = file.name.toLowerCase();
        if (!lower.endsWith('.pdf') && !lower.endsWith('.txt') && !lower.endsWith('.md')) {
          failures.push({ filename: file.name, reason: 'Only .pdf, .txt, and .md files are supported for manuscript dossiers.' });
          continue;
        }
        this.batchUploadStatus.set(
          files.length > 1 ? `Uploading ${i + 1} of ${files.length}: ${file.name}…` : `Uploading ${file.name}…`,
        );
        const title = titleFromFilename(file.name) || file.name;
        const res = await this.api.client.POST('/api/dossiers', {
          body: {
            title,
            doc_type: this.quickDocType,
            draft_label: this.quickDraftLabel.trim(),
            rubric_id: rubricId,
            follows_source_id: null,
          },
        });
        if (res.error || !res.data) {
          failures.push({ filename: file.name, reason: extractError(res.error, 'Could not create dossier') });
          continue;
        }
        const rec = res.data as Record<string, unknown>;
        const src = this.asRecord(rec['source']);
        const sid = String(src['id'] ?? '');
        const slug = String(src['slug'] ?? '');
        try {
          await this.api.uploadDossierBody(sid || slug, file);
          created.push({ title, slug });
        } catch (err) {
          // Clean up empty shell dossier if body upload failed
          if (sid || slug) {
            await this.api.client.DELETE('/api/dossiers/{ref}', { params: { path: { ref: sid || slug } } }).catch(() => undefined);
          }
          failures.push({ filename: file.name, reason: err instanceof Error ? err.message : 'Manuscript upload failed' });
        }
      }
      if (created.length > 0) await this.loadLists();
      const stillOnList = !this.activeSlug() && !this.isRubricsRoute();
      if (created.length === 1 && failures.length === 0) {
        this.toast.show('Dossier created & citations scanned', 'success');
        if (stillOnList) this.openDossier(created[0].slug, true);
      } else {
        if (stillOnList) this.dossierUploadSummary.set({ created, failures });
        if (created.length > 0 && failures.length === 0) {
          this.toast.show(`Created ${created.length} dossiers`, 'success');
        } else if (failures.length > 0) {
          this.toast.show(`Created ${created.length}, failed ${failures.length}`, created.length > 0 ? 'info' : 'error');
        }
      }
    } finally {
      this.batchUploading.set(false);
      this.batchUploadStatus.set('');
    }
  }

  // ==================== DOSSIERS LIST ACTIONS ====================
  toggleCreateOpen(): void {
    const next = !this.createOpen();
    this.createOpen.set(next);
    if (next) {
      // Pre-fill most recently used rubric & doc type to cut per-thesis clicks (U7-22)
      const savedType = readStoredPreference(LAST_DOCTYPE_KEY);
      if (VALID_DOC_TYPES.includes(savedType as DocType)) {
        this.newDocType = savedType as DocType;
      }
      if (!this.newRubricId) {
        const savedRubric = readStoredPreference(LAST_RUBRIC_KEY);
        if (savedRubric && this.rubrics().some((r) => String(r['id'] ?? '') === savedRubric)) {
          this.newRubricId = savedRubric;
        }
      }
    }
  }

  onNewBodyFile(ev: Event): void {
    const input = ev.target as HTMLInputElement;
    const file = input.files?.[0] ?? null;
    this.newBodyFile = file;
    if (file && !this.newTitle.trim()) {
      this.newTitle = titleFromFilename(file.name);
    }
    input.value = '';
  }

  async createDossier(): Promise<void> {
    if (this.saving()) return;
    const title = this.newTitle.trim();
    if (!title) return;
    this.saving.set(true);
    try {
      const chosenType = this.newDocType;
      const chosenRubric = this.newRubricId;
      const res = await this.api.client.POST('/api/dossiers', {
        body: {
          title,
          doc_type: chosenType,
          draft_label: this.newDraftLabel.trim(),
          rubric_id: chosenRubric || null,
          follows_source_id: this.newFollowsId || null,
        },
      });
      if (res.error || !res.data) {
        this.toast.show(extractError(res.error, 'Could not create dossier'), 'error');
        return;
      }
      writeStoredPreference(LAST_DOCTYPE_KEY, chosenType);
      if (chosenType !== 'artifacts') this.quickDocType = chosenType;
      if (chosenRubric) {
        writeStoredPreference(LAST_RUBRIC_KEY, chosenRubric);
        this.quickRubricId.set(chosenRubric);
      }
      const created = res.data as Record<string, unknown>;
      const src = this.asRecord(created['source']);
      const sid = String(src['id'] ?? '');
      const slug = String(src['slug'] ?? '');
      if (this.newBodyFile && (sid || slug)) {
        try {
          await this.api.uploadDossierBody(sid || slug, this.newBodyFile);
        } catch (err) {
          this.toast.show(err instanceof Error ? err.message : 'Manuscript upload failed', 'error');
        }
      }
      this.newTitle = '';
      this.newDraftLabel = '';
      this.newRubricId = '';
      this.newFollowsId = '';
      this.newBodyFile = null;
      this.createOpen.set(false);
      this.toast.show('Dossier created', 'success');
      await this.loadLists();
      if (slug) this.openDossier(slug, true);
    } finally {
      this.saving.set(false);
    }
  }

  async deleteDossier(ref: string, slug = ref): Promise<void> {
    if (this.deletingDossierSlug()) return;
    this.deletingDossierSlug.set(slug);
    try {
      const res = await this.api.client.DELETE('/api/dossiers/{ref}', { params: { path: { ref } } });
      this.confirmDeleteDossierSlug.set('');
      if (res.error) {
        this.toast.show(extractError(res.error, 'Delete failed'), 'error');
        return;
      }
      const s = readGradingSession();
      if (s.lastSlug === slug) writeGradingSession({ ...s, lastSlug: '' });
      this.toast.show('Dossier deleted', 'info');
      await this.loadLists();
      if (this.activeSlug() === slug || this.activeSlug() === ref) this.backToDossiers(true);
    } finally {
      this.deletingDossierSlug.set('');
    }
  }

  openDossier(slug: string, skipConfirm = false): void {
    if (!skipConfirm && this.activeSlug() && this.activeSlug() !== slug && !this.confirmLeaveIfDirty()) {
      return;
    }
    this.tab.set('overview');
    void this.router.navigate(['/grading', slug]);
  }

  backToDossiers(skipConfirm = false): void {
    if (!skipConfirm && !this.confirmLeaveIfDirty()) return;
    const s = readGradingSession();
    writeGradingSession({ ...s, lastSlug: '' });
    void this.router.navigate(['/grading']);
  }

  openRubricsPage(): void {
    if (!this.confirmLeaveIfDirty()) return;
    void this.router.navigate(['/grading/rubrics']);
  }

  // ==================== RUBRICS MANAGER ====================
  rubricUsageCount(rubricId: string): number {
    return countRubricUsage(rubricId, this.dossiers());
  }

  presetTitle(templateKey: string): string {
    return PRESET_RUBRIC_DEFS[templateKey]?.title ?? templateKey;
  }

  nextCopySlugForTitle(title: string): string {
    return nextUniqueRubricSlug(
      slugify(title, 48) || 'rubric',
      this.rubrics().map((r) => String(r['slug'] ?? '')),
    );
  }

  async seedRubric(templateKey: string): Promise<void> {
    if (this.saving()) return;
    const exists = this.rubrics().some((r) => String(r['slug'] ?? '') === templateKey);
    if (exists) {
      this.pendingPresetCollision.set(templateKey);
      return;
    }
    await this.confirmOverwritePreset(templateKey);
  }

  async confirmOverwritePreset(templateKey: string): Promise<void> {
    if (this.saving()) return;
    this.saving.set(true);
    try {
      const res = await this.api.client.POST('/api/rubrics/seed/{template_key}', {
        params: { path: { template_key: templateKey } },
      });
      this.pendingPresetCollision.set('');
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not load preset'), 'error');
        return;
      }
      this.toast.show('Rubric preset added', 'success');
      await this.loadLists();
    } finally {
      this.saving.set(false);
    }
  }

  async addPresetCopy(templateKey: string): Promise<void> {
    if (this.saving()) return;
    const tpl = PRESET_RUBRIC_DEFS[templateKey];
    if (!tpl) {
      await this.confirmOverwritePreset(templateKey);
      return;
    }
    const copySlug = nextUniqueRubricSlug(
      templateKey,
      this.rubrics().map((r) => String(r['slug'] ?? '')),
    );
    const suffix = copySlug.replace(new RegExp(`^${templateKey}-`), '') || 'copy';
    this.saving.set(true);
    try {
      const res = await this.api.client.POST('/api/rubrics', {
        body: {
          slug: copySlug,
          title: `${tpl.title} (${suffix})`,
          scale: [...tpl.scale],
          criteria: tpl.criteria.map((c) => ({ ...c })),
        },
      });
      this.pendingPresetCollision.set('');
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not add preset copy'), 'error');
        return;
      }
      this.toast.show('Rubric copy added', 'success');
      await this.loadLists();
    } finally {
      this.saving.set(false);
    }
  }

  toggleRubricForm(): void {
    if (this.rubricFormOpen()) {
      this.cancelRubricForm();
      return;
    }
    this.editingRubricSlug = '';
    this.editingRubricId = '';
    this.editingRubricOrigScale = '';
    this.editingRubricOrigKeys = '';
    this.rbTitle = '';
    this.rbScaleText = '1.0, 1.3, 1.7, 2.0, 2.3, 2.7, 3.0, 3.3, 3.7, 4.0, 5.0';
    this.rbCriteriaText = '';
    this.rbCriteriaRows = [{ key: '', label: '', description: '' }];
    this.rubricFormCollision.set(null);
    this.confirmSaveInUseRubric.set(false);
    this.rubricFormError.set('');
    this.rubricFormOpen.set(true);
  }

  editRubric(rb: Record<string, unknown>): void {
    this.editingRubricSlug = String(rb['slug'] ?? '');
    this.editingRubricId = String(rb['id'] ?? '');
    this.rbTitle = String(rb['title'] ?? '');
    const scale = this.rubricScale(rb);
    this.rbScaleText = scale.join(', ');
    this.editingRubricOrigScale = scale.join('|');
    const crits = this.rubricCriteria(rb);
    this.editingRubricOrigKeys = crits.map((c) => c.key).join('|');
    this.rbCriteriaRows = crits.length > 0
      ? crits.map((c) => ({ key: c.key, label: c.label, description: c.description ?? '' }))
      : [{ key: '', label: '', description: '' }];
    this.rbCriteriaText = '';
    this.rubricFormCollision.set(null);
    this.confirmSaveInUseRubric.set(false);
    this.rubricFormError.set('');
    this.rubricFormOpen.set(true);
    setTimeout(() => {
      this.rubricFormCard()?.nativeElement.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }, 0);
  }

  cancelRubricForm(): void {
    this.editingRubricSlug = '';
    this.editingRubricId = '';
    this.editingRubricOrigScale = '';
    this.editingRubricOrigKeys = '';
    this.rbTitle = '';
    this.rbCriteriaText = '';
    this.rbCriteriaRows = [{ key: '', label: '', description: '' }];
    this.rubricFormCollision.set(null);
    this.confirmSaveInUseRubric.set(false);
    this.rubricFormError.set('');
    this.rubricFormOpen.set(false);
  }

  addCriterionRow(): void {
    this.rbCriteriaRows = [...this.rbCriteriaRows, { key: '', label: '', description: '' }];
    this.rubricFormError.set('');
  }

  updateCriterionRow(index: number, field: 'label' | 'description', value: string): void {
    this.rbCriteriaRows = this.rbCriteriaRows.map((row, idx) =>
      idx === index ? { ...row, [field]: value } : row,
    );
    this.rubricFormError.set('');
  }

  removeCriterionRow(index: number): void {
    if (this.rbCriteriaRows.length <= 1) return;
    this.rbCriteriaRows = this.rbCriteriaRows.filter((_, idx) => idx !== index);
  }

  onBulkCriteriaTextChange(val: string): void {
    this.rbCriteriaText = val;
    this.rubricFormError.set('');
  }

  private collectFormCriteria(): Array<{ key: string; label: string; description: string }> {
    const structured = buildRubricCriteriaFromRows(this.rbCriteriaRows);
    const bulk = parseBulkCriteriaText(this.rbCriteriaText);
    if (structured.length === 0) return bulk;
    if (bulk.length === 0) return structured;
    return buildRubricCriteriaFromRows([...structured, ...bulk]);
  }

  async saveRubric(confirmedInUse = false, forceCopySlug = ''): Promise<void> {
    if (this.saving()) return;
    const title = this.rbTitle.trim();
    const scale = this.rbScaleText.split(',').map((s) => s.trim()).filter(Boolean);
    const criteria = this.collectFormCriteria();
    if (!title) {
      this.rubricFormError.set('Enter a rubric title.');
      return;
    }
    if (criteria.length === 0) {
      this.rubricFormError.set('Add at least one criterion.');
      this.toast.show('Add at least one criterion', 'error');
      return;
    }
    this.rubricFormError.set('');

    if (!this.editingRubricSlug && !forceCopySlug) {
      const collision = findRubricCollision(title, this.rubrics());
      if (collision) {
        this.rubricFormCollision.set(collision);
        return;
      }
    }

    if (this.editingRubricSlug && !confirmedInUse && this.editingRubricUsageCount() > 0) {
      const scaleChanged = scale.join('|') !== this.editingRubricOrigScale;
      const keysChanged = criteria.map((c) => c.key).join('|') !== this.editingRubricOrigKeys;
      if (scaleChanged || keysChanged) {
        this.confirmSaveInUseRubric.set(true);
        return;
      }
    }

    const slug = forceCopySlug || this.editingRubricSlug || slugify(title, 48) || 'rubric';
    this.saving.set(true);
    try {
      const res = await this.api.client.POST('/api/rubrics', { body: { slug, title, scale, criteria } });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Save rubric failed'), 'error');
        return;
      }
      this.cancelRubricForm();
      this.toast.show('Rubric saved', 'success');
      await this.loadLists();
    } finally {
      this.saving.set(false);
    }
  }

  async saveRubricAsCopy(): Promise<void> {
    const copySlug = this.nextCopySlugForTitle(this.rbTitle);
    this.rubricFormCollision.set(null);
    await this.saveRubric(false, copySlug);
  }

  async deleteRubric(id: string): Promise<void> {
    const res = await this.api.client.DELETE('/api/rubrics/{ref}', { params: { path: { ref: id } } });
    this.confirmDeleteRubricId.set('');
    if (res.error) {
      this.toast.show(extractError(res.error, 'Delete rubric failed'), 'error');
      return;
    }
    this.toast.show('Rubric deleted', 'info');
    await this.loadLists();
  }

  // ==================== WORKBENCH: BODY & ATTACHMENTS ====================
  selectActiveDoc(sourceId: string): void {
    const curId = String(this.activeDoc()?.['id'] ?? '');
    if (sourceId !== curId) {
      this.annotations.set([]);
    }
    this.viewerJump.set(null);
    this.activeDocId.set(sourceId);
  }

  onUploadBody(ev: Event): void {
    const input = ev.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    const ms = this.asRecord(this.dossierData()?.['manuscript']);
    if (ms['has_body']) {
      // Require 2-step inline confirmation before overwriting an existing thesis body (U7-6)
      this.pendingReplaceFile.set(file);
      this.confirmReplaceBody.set(true);
      return;
    }
    void this.performUploadBody(file);
  }

  cancelReplaceBody(): void {
    this.confirmReplaceBody.set(false);
    this.pendingReplaceFile.set(null);
  }

  async confirmUploadReplacementBody(): Promise<void> {
    const file = this.pendingReplaceFile();
    if (!file) return;
    await this.performUploadBody(file);
  }

  private async performUploadBody(file: File): Promise<void> {
    const slug = this.activeSlug();
    const ref = this.activeDossierRef();
    if (!ref || this.uploadingBody()) return;
    this.uploadingBody.set(true);
    try {
      const updated = await this.api.uploadDossierBody(ref, file);
      this.confirmReplaceBody.set(false);
      this.pendingReplaceFile.set(null);
      this.activeDocId.set(String(updated['id'] ?? ''));
      this.viewerRemountTick.update((n) => n + 1);
      this.toast.show('Manuscript uploaded & citations scanned', 'success');
      if (slug) await this.loadDossier(slug);
    } catch (err) {
      this.toast.show(err instanceof Error ? err.message : 'Manuscript upload failed', 'error');
    } finally {
      this.uploadingBody.set(false);
    }
  }

  async onUploadAttachments(ev: Event): Promise<void> {
    const input = ev.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = '';
    const slug = this.activeSlug();
    const ref = this.activeDossierRef();
    if (!files.length || !ref) return;
    this.uploadingAtt.set(true);
    try {
      let lastId = '';
      for (const f of files) {
        const res = await this.api.uploadDossierAttachment(ref, f, {
          title: files.length === 1 ? this.attachTitle.trim() : '',
          resource_kind: this.attachKind,
        });
        lastId = String(res['id'] ?? '');
      }
      this.attachTitle = '';
      this.attachBarOpen.set(false);
      if (lastId) this.activeDocId.set(lastId);
      this.toast.show(`Attached ${files.length} material(s)`, 'success');
      if (slug) await this.loadDossier(slug);
    } catch (err) {
      this.toast.show(err instanceof Error ? err.message : 'Attachment upload failed', 'error');
    } finally {
      this.uploadingAtt.set(false);
    }
  }

  async deleteAttachment(attId: string): Promise<void> {
    if (this.deletingAttId()) return;
    this.deletingAttId.set(attId);
    try {
      const res = await this.api.client.DELETE('/api/sources/{ref}', { params: { path: { ref: attId } } });
      this.confirmDeleteAttId.set('');
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not remove attachment'), 'error');
        return;
      }
      if (this.activeDocId() === attId) this.activeDocId.set('');
      this.toast.show('Attachment removed', 'info');
      if (this.activeSlug()) await this.loadDossier(this.activeSlug());
    } finally {
      this.deletingAttId.set('');
    }
  }

  async saveDossierMeta(): Promise<void> {
    if (this.saving()) return;
    const ev = this.asRecord(this.dossierData()?.['evaluation']);
    const id = String(ev['id'] ?? '');
    const cleanTitle = this.metaTitle.trim();
    if (!id || !cleanTitle) return;
    this.saving.set(true);
    try {
      const body = {
        title: cleanTitle,
        doc_type: this.metaDocType,
        draft_label: this.metaDraftLabel.trim(),
        follows_source_id: this.metaFollowsId || null,
        clear_follows: !this.metaFollowsId,
      };
      try {
        await this.api.rawRequest('PATCH', `/api/evaluations/${encodeURIComponent(id)}`, body);
      } catch (err) {
        const msg = err instanceof Error ? err.message : '';
        if (msg === 'Not Found' || msg === 'Method Not Allowed') {
          const fallback = await this.api.client.PATCH('/api/reviews/{ref}', {
            params: { path: { ref: id } },
            body: {
              title: cleanTitle,
              doc_type: this.metaDocType,
              draft_label: this.metaDraftLabel.trim(),
              follows_source_id: this.metaFollowsId || null,
              clear_follows: !this.metaFollowsId,
            },
          });
          if (fallback.error) {
            this.toast.show(extractError(fallback.error, 'Could not save settings'), 'error');
            return;
          }
        } else {
          this.toast.show(msg || 'Could not save settings', 'error');
          return;
        }
      }
      const ms = this.asRecord(this.dossierData()?.['manuscript']);
      const msId = String(ms['id'] ?? '');
      if (msId && Number(ms['pages'] || 0) > 0) {
        const hadManualOffset = ms['page_offset'] !== null && ms['page_offset'] !== undefined;
        let nextOffset: number | undefined;
        let clearOffset = false;
        if (this.metaPageOffsetActive) {
          const pdfP = Math.max(1, Math.floor(Number(this.metaPdfAnchor) || 1));
          const refP = Math.max(1, Math.floor(Number(this.metaRefAnchor) || 1));
          const computed = computePageOffset(pdfP, refP);
          if (!hadManualOffset || Number(ms['page_offset']) !== computed) {
            nextOffset = computed;
          }
        } else if (hadManualOffset) {
          clearOffset = true;
        }
        if (nextOffset !== undefined || clearOffset) {
          const pmRes = await this.api.client.PATCH('/api/sources/{ref}/meta', {
            params: { path: { ref: msId } },
            body: {
              ...(nextOffset !== undefined ? { page_offset: nextOffset } : {}),
              clear_page_offset: clearOffset,
            },
          });
          if (pmRes.error) {
            this.toast.show(extractError(pmRes.error, 'Could not save page numbering'), 'error');
            return;
          }
        }
      }
      this.metaDirty.set(false);
      this.toast.show('Dossier updated', 'success');
      if (this.activeSlug()) await this.loadDossier(this.activeSlug());
      void this.loadLists();
    } finally {
      this.saving.set(false);
    }
  }

  // ==================== CHECKS & SELECTIVE CITATION AUDIT ====================
  openCitationsTab(): void {
    this.setActiveTab('citations');
    if (this.activeSlug() && !this.citationsData()) {
      void this.loadCitations(this.activeSlug(), this.activeDossierRef());
    }
  }

  async runCheck(only: '' | 'quality' | 'results' | 'materials' | 'followup'): Promise<void> {
    if (this.checkStarting()) return;
    const ref = this.activeDossierRef();
    if (!ref) return;
    this.checkStarting.set(true);
    try {
      const text = `--manuscript ${ref}` + (only ? ` --only ${only}` : '');
      const res = await this.api.client.POST('/api/jobs', { body: { cmd: 'verify', text } });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not start /verify'), 'error');
        return;
      }
      const label = only === 'quality' ? 'Critique & Rigor' : (only || 'full check');
      this.toast.show(`Started /verify (${label})`, 'success');
    } finally {
      this.checkStarting.set(false);
    }
  }

  async scanAndVerifyCitations(): Promise<void> {
    if (this.scanVerifyBusy() || this.citBusy()) return;
    const slug = this.activeSlug();
    const ref = this.activeDossierRef();
    if (!ref) return;
    this.scanVerifyBusy.set(true);
    try {
      await this.scanCitations();
      if (this.activeSlug() !== slug) return;
      const selRes = await this.api.client.POST('/api/dossiers/{ref}/citations/select', {
        params: { path: { ref } },
        body: { preset: 'all_in_library', count: 50, section: null, only_in_library: true, unverified_only: true },
      });
      if (this.activeSlug() !== slug) return;
      if (selRes.error) {
        this.toast.show(extractError(selRes.error, 'Could not select citations'), 'error');
        return;
      }
      const ids = (((selRes.data as Record<string, unknown> | undefined)?.['citation_ids'] as string[] | undefined) ?? []).map(String);
      this.selectedCitationIds.set(new Set(ids));
      if (ids.length === 0) {
        this.toast.show('No unverified in-library citations to check', 'info');
        return;
      }
      await this.verifySelectedCitations();
    } finally {
      this.scanVerifyBusy.set(false);
    }
  }

  async scanCitations(): Promise<void> {
    const slug = this.activeSlug();
    const ref = this.activeDossierRef();
    if (!ref) return;
    const seq = ++this.citationsLoadSeq;
    this.citBusy.set(true);
    try {
      const res = await this.api.client.POST('/api/dossiers/{ref}/citations/scan', { params: { path: { ref } } });
      if (seq !== this.citationsLoadSeq || this.activeSlug() !== slug) return;
      if (res.error) {
        this.toast.show(extractError(res.error, 'Citation scan failed'), 'error');
        return;
      }
      if (res.data) {
        const d = res.data as Record<string, unknown>;
        this.citationsData.set(d);
        this.pruneSelectedCitations(d);
        this.toast.show('Citation inventory rescanned', 'success');
      }
    } finally {
      if (seq === this.citationsLoadSeq) this.citBusy.set(false);
    }
  }

  async rematchCitations(): Promise<void> {
    const slug = this.activeSlug();
    const ref = this.activeDossierRef();
    if (!ref) return;
    const seq = ++this.citationsLoadSeq;
    this.citBusy.set(true);
    try {
      const res = await this.api.client.POST('/api/dossiers/{ref}/citations/rematch', { params: { path: { ref } } });
      if (seq !== this.citationsLoadSeq || this.activeSlug() !== slug) return;
      if (res.error) {
        this.toast.show(extractError(res.error, 'Citation rematch failed'), 'error');
        return;
      }
      if (res.data) {
        const d = res.data as Record<string, unknown>;
        this.citationsData.set(d);
        this.pruneSelectedCitations(d);
        this.toast.show('Citations rematched against Research library', 'success');
      }
    } finally {
      if (seq === this.citationsLoadSeq) this.citBusy.set(false);
    }
  }

  async applyCitationPreset(
    preset: 'spot_check' | 'high_risk' | 'core_refs' | 'section' | 'all_in_library',
    count: number,
    section?: string,
  ): Promise<void> {
    const slug = this.activeSlug();
    const ref = this.activeDossierRef();
    if (!ref) return;
    const seq = ++this.citationPresetSeq;
    const res = await this.api.client.POST('/api/dossiers/{ref}/citations/select', {
      params: { path: { ref } },
      body: { preset, count, section: section ?? null, only_in_library: true, unverified_only: true },
    });
    if (seq !== this.citationPresetSeq || this.activeSlug() !== slug) return;
    if (res.error) {
      this.toast.show(extractError(res.error, 'Could not apply citation preset'), 'error');
      return;
    }
    if (res.data) {
      const d = res.data as Record<string, unknown>;
      const ids = ((d['citation_ids'] as string[] | undefined) ?? []).map(String);
      this.selectedCitationIds.set(new Set(ids));
      this.toast.show(`Selected ${ids.length} citation occurrence(s)`, ids.length ? 'success' : 'info');
    }
  }

  onSelectPresetSection(sec: string): void {
    this.presetSection.set(sec);
    if (sec) void this.applyCitationPreset('section', 30, sec);
  }

  clearSelectedCitations(): void {
    this.selectedCitationIds.set(new Set());
  }

  isRefVerifiable(r: Record<string, unknown>): boolean {
    return isCitationVerifiable(r);
  }

  isOccVerifiable(o: Record<string, unknown>): boolean {
    return isCitationVerifiable(o);
  }

  toggleCitationId(id: string, checked: boolean): void {
    const occ = this.citationOccurrences().find((o) => String(o['id']) === id);
    if (checked && !isCitationVerifiable(occ)) return;
    this.selectedCitationIds.update((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  isRefSelected(r: Record<string, unknown>): boolean {
    if (!isCitationVerifiable(r)) return false;
    const ids = (r['occurrence_ids'] as string[] | undefined) ?? [];
    if (!ids.length) return false;
    const sel = this.selectedCitationIds();
    return ids.every((id) => sel.has(String(id)));
  }

  isRefIndeterminate(r: Record<string, unknown>): boolean {
    if (!isCitationVerifiable(r)) return false;
    const ids = (r['occurrence_ids'] as string[] | undefined) ?? [];
    if (ids.length <= 1) return false;
    const sel = this.selectedCitationIds();
    const count = ids.filter((id) => sel.has(String(id))).length;
    return count > 0 && count < ids.length;
  }

  toggleRefSelection(r: Record<string, unknown>, checked: boolean): void {
    if (checked && !isCitationVerifiable(r)) return;
    const ids = (r['occurrence_ids'] as string[] | undefined) ?? [];
    this.selectedCitationIds.update((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (checked) next.add(String(id));
        else next.delete(String(id));
      }
      return next;
    });
  }

  isCitationMismatchActive(o: Record<string, unknown>): boolean {
    if (o['quote_match'] !== 'mismatch') return false;
    if (o['finding_verdict'] === 'supported') return false;
    return !this.dismissedMismatchIds().has(String(o['id'] ?? ''));
  }

  async dismissQuoteMismatch(o: Record<string, unknown>): Promise<void> {
    const citId = String(o['id'] ?? '');
    const ev = this.asRecord(this.dossierData()?.['evaluation']);
    const evalId = String(ev['id'] ?? '');
    if (!citId || !evalId || this.dismissingMismatchId()) return;
    this.dismissingMismatchId.set(citId);
    try {
      const payload: Record<string, unknown> = { citation_id: citId };
      if (o['page']) payload['page'] = Number(o['page']);
      if (o['line_no']) payload['line'] = Number(o['line_no']);
      if (typeof o['citing_text'] === 'string' && o['citing_text'].trim()) {
        payload['claim_quote'] = o['citing_text'].trim();
      }
      if (o['matched_source_id']) payload['cited_source_id'] = String(o['matched_source_id']);
      const res = await this.api.client.POST('/api/evaluations/{ref}/findings', {
        params: { path: { ref: evalId } },
        body: {
          category: 'cited_claims',
          verdict_kind: 'supported',
          payload,
          comment: 'Quote mismatch warning dismissed',
        },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not dismiss quote mismatch'), 'error');
        return;
      }
      this.dismissedMismatchIds.update((prev) => {
        const next = new Set(prev);
        next.add(citId);
        return next;
      });
      this.toast.show('Quote mismatch warning dismissed', 'success');
      if (this.activeSlug()) await this.loadDossier(this.activeSlug(), true);
    } finally {
      this.dismissingMismatchId.set('');
    }
  }

  async verifySelectedCitations(): Promise<void> {
    if (this.verifyingCitations()) return;
    const ref = this.activeDossierRef();
    const ids = this.selectedVerifiableIds();
    if (!ref || ids.length === 0) return;
    this.verifyingCitations.set(true);
    try {
      // Queue in batches safely under 500-char gate limit (<= 28 IDs & <= 480 chars per batch)
      const prefix = `--manuscript ${ref} --only citations --citations `;
      const batches: string[][] = [];
      let cur: string[] = [];
      let curLen = prefix.length;
      for (const id of ids) {
        const addLen = (cur.length > 0 ? 1 : 0) + id.length;
        if (cur.length > 0 && (cur.length >= 28 || curLen + addLen > 480)) {
          batches.push(cur);
          cur = [id];
          curLen = prefix.length + id.length;
        } else {
          cur.push(id);
          curLen += addLen;
        }
      }
      if (cur.length > 0) batches.push(cur);

      let started = 0;
      let queuedCount = 0;
      let failed = 0;
      let firstErr = '';
      for (const batch of batches) {
        const text = prefix + batch.join(',');
        const res = await this.api.client.POST('/api/jobs', { body: { cmd: 'verify', text } });
        if (res.error) {
          failed += 1;
          if (!firstErr) firstErr = extractError(res.error, 'Could not start citation audit');
        } else {
          started += 1;
          queuedCount += batch.length;
        }
      }
      if (failed > 0 && started === 0) {
        this.toast.show(firstErr || 'Could not start citation audit', 'error');
        return;
      }
      if (failed > 0) {
        this.toast.show(`Queued ${queuedCount}/${ids.length} citation(s) (${failed} batch failed: ${firstErr})`, 'error');
        return;
      }
      this.toast.show(
        batches.length > 1
          ? `Verifying ${queuedCount} selected citation(s) in ${started} batches`
          : `Verifying ${queuedCount} selected citation(s)`,
        'success',
      );
    } finally {
      this.verifyingCitations.set(false);
    }
  }

  onCitDragEnter(ev: DragEvent): void {
    if (this.citUploadingPapers() || !this.hasFilesTransfer(ev)) return;
    ev.preventDefault();
    this.citDragDepth += 1;
    this.citDragOver.set(true);
  }

  onCitDragOver(ev: DragEvent): void {
    if (this.citUploadingPapers() || !this.hasFilesTransfer(ev)) return;
    ev.preventDefault();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'copy';
    this.citDragOver.set(true);
  }

  onCitDragLeave(ev: DragEvent): void {
    if (this.citDragDepth === 0) return;
    ev.preventDefault();
    this.citDragDepth = Math.max(0, this.citDragDepth - 1);
    if (this.citDragDepth === 0) this.citDragOver.set(false);
  }

  onCitDrop(ev: DragEvent): void {
    if (!this.hasFilesTransfer(ev)) return;
    ev.preventDefault();
    this.citDragDepth = 0;
    this.citDragOver.set(false);
    if (this.citUploadingPapers()) return;
    const files = Array.from(ev.dataTransfer?.files ?? []);
    if (files.length > 0) void this.uploadMissingPapersBatch(files);
  }

  onCitBatchUpload(ev: Event): void {
    const input = ev.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = '';
    if (files.length > 0) void this.uploadMissingPapersBatch(files);
  }

  async uploadMissingPapersBatch(files: File[]): Promise<void> {
    const slug = this.activeSlug();
    const ref = this.activeDossierRef();
    if (!slug || !ref || files.length === 0 || this.citUploadingPapers()) return;
    this.citUploadingPapers.set(true);
    let added = 0;
    let duplicates = 0;
    let failed = 0;
    let firstErr = '';
    try {
      for (let i = 0; i < files.length; i += 1) {
        const file = files[i];
        if (!file.name.toLowerCase().endsWith('.pdf')) {
          failed += 1;
          if (!firstErr) firstErr = `${file.name}: only .pdf files can be added as cited papers`;
          continue;
        }
        if (this.activeSlug() === slug) {
          this.citUploadStatus.set(
            files.length > 1 ? `Uploading ${i + 1} of ${files.length}: ${file.name}…` : `Uploading ${file.name}…`,
          );
        }
        try {
          await this.api.uploadSource(file, 'paper', {});
          added += 1;
        } catch (err) {
          if (err instanceof UploadError && err.duplicate) {
            duplicates += 1;
          } else {
            failed += 1;
            if (!firstErr) firstErr = `${file.name}: ${err instanceof Error ? err.message : 'upload failed'}`;
          }
        }
      }
      if (added > 0 || duplicates > 0) {
        if (this.activeSlug() === slug) this.citUploadStatus.set('Rematching citations…');
        const seq = ++this.citationsLoadSeq;
        const rematchRes = await this.api.client.POST('/api/dossiers/{ref}/citations/rematch', {
          params: { path: { ref } },
        });
        if (rematchRes.data && this.activeSlug() === slug && seq === this.citationsLoadSeq) {
          const d = rematchRes.data as Record<string, unknown>;
          this.citationsData.set(d);
          this.pruneSelectedCitations(d);
        }
      }
      const bits: string[] = [];
      if (added > 0) bits.push(`Added ${added} PDF${added === 1 ? '' : 's'}`);
      if (duplicates > 0) bits.push(`${duplicates} already in library`);
      if (failed > 0) bits.push(`${failed} failed${firstErr ? ` (${firstErr})` : ''}`);
      if (bits.length > 0) {
        this.toast.show(bits.join(' · '), failed > 0 && added === 0 ? 'error' : 'success');
      }
    } finally {
      this.citUploadingPapers.set(false);
      this.citUploadStatus.set('');
    }
  }

  async uploadMissingPaper(ev: Event, _ref: Record<string, unknown>): Promise<void> {
    const input = ev.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    await this.uploadMissingPapersBatch([file]);
  }

  // ==================== FINDINGS & VIEWER SELECTION HOOKS ====================
  private captureActiveAttachmentForComment(): void {
    const doc = this.activeDoc();
    if (doc && doc['parent_source_id']) {
      this.newCommentSourceId = String(doc['id'] ?? '');
      this.newCommentSourceLabel = String(doc['title'] || doc['slug'] || 'Attachment');
    } else {
      this.newCommentSourceId = '';
      this.newCommentSourceLabel = '';
    }
  }

  toggleCommentForm(): void {
    const next = !this.commentFormOpen();
    if (next) {
      this.captureActiveAttachmentForComment();
      if (this.newCommentSourceId) this.newCommentCategory = 'materials';
    }
    this.commentFormOpen.set(next);
    if (next) queueMicrotask(() => this.reviewNoteTextarea()?.nativeElement.focus());
  }

  clearCommentTargetAttachment(): void {
    this.newCommentSourceId = '';
    this.newCommentSourceLabel = '';
  }

  onDiscussSelection(sel: SourceSelectionEvent): void {
    this.chatSelection.set(sel.text);
    this.panelOpen.set(true);
    this.openChatTab();
  }

  onSelectionAddComment(sel: SourceSelectionEvent): void {
    this.captureActiveAttachmentForComment();
    this.newCommentQuote = sel.text;
    this.newCommentPage = sel.page;
    this.newCommentLine = sel.line;
    this.newCommentText = '';
    if (this.newCommentSourceId) this.newCommentCategory = 'materials';
    this.commentFormOpen.set(true);
    this.panelOpen.set(true);
    this.setActiveTab('findings');
    queueMicrotask(() => this.reviewNoteTextarea()?.nativeElement.focus());
  }

  onAnnotationAddComment(ann: Record<string, unknown>): void {
    this.captureActiveAttachmentForComment();
    this.newCommentQuote = String(ann['text'] ?? '');
    this.newCommentPage = ann['page'] ? Number(ann['page']) : null;
    this.newCommentLine = parseAnnotationLine(ann);
    this.newCommentText = String(ann['note'] ?? '');
    if (this.newCommentSourceId) this.newCommentCategory = 'materials';
    this.commentFormOpen.set(true);
    this.panelOpen.set(true);
    this.setActiveTab('findings');
    queueMicrotask(() => this.reviewNoteTextarea()?.nativeElement.focus());
  }

  onSelectionCheckCitation(sel: SourceSelectionEvent): void {
    // Match selected text against scanned occurrences, or fall back to Grading Chat
    const low = sel.text.toLowerCase();
    const hit = this.citationOccurrences().find(
      (o) =>
        (sel.page && Number(o['page'] ?? 0) === sel.page && String(o['citing_text'] ?? '').toLowerCase().includes(low.slice(0, 30))) ||
        String(o['citing_text'] ?? '').toLowerCase().includes(low.slice(0, 40)),
    );
    if (hit) {
      this.citView.set('occurrences');
      this.panelOpen.set(true);
      this.setActiveTab('citations');
      if (isCitationVerifiable(hit)) {
        const curFilter = this.citFilter().trim().toLowerCase();
        if (curFilter) {
          const hay = `${hit['ref_key'] ?? ''} ${hit['citing_text'] ?? ''} ${hit['section'] ?? ''} ${hit['matched_slug'] ?? ''}`.toLowerCase();
          if (!hay.includes(curFilter)) this.citFilter.set('');
        }
        this.selectedCitationIds.set(new Set([String(hit['id'])]));
        this.toast.show(`Selected citation ${String(hit['ref_key'])} — click Verify selected`, 'info');
      } else {
        this.citFilter.set(String(hit['ref_key'] ?? ''));
        this.toast.show(`Citation ${String(hit['ref_key'])} is not in your Research library — upload its PDF first to verify`, 'info');
      }
    } else {
      this.chatSelection.set(sel.text);
      this.panelOpen.set(true);
      this.openChatTab();
      this.toast.show('Passed selection to Grading Chat to check citation', 'info');
    }
  }

  clearCommentForm(): void {
    this.newCommentQuote = '';
    this.newCommentText = '';
    this.newCommentPage = null;
    this.newCommentLine = null;
    this.newCommentSourceId = '';
    this.newCommentSourceLabel = '';
    this.commentFormOpen.set(false);
  }

  onReviewNoteKeydown(ev: KeyboardEvent): void {
    if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
      ev.preventDefault();
      void this.submitHumanComment();
    } else if (ev.key === 'Escape') {
      ev.stopPropagation();
      this.clearCommentForm();
    }
  }

  async submitHumanComment(): Promise<void> {
    if (this.commentSaving()) return;
    const ev = this.asRecord(this.dossierData()?.['evaluation']);
    const id = String(ev['id'] ?? '');
    if (!id || !this.newCommentText.trim()) return;
    const payload: Record<string, unknown> = {};
    if (this.newCommentPage) payload['page'] = this.newCommentPage;
    if (this.newCommentLine) payload['line'] = this.newCommentLine;
    if (this.newCommentQuote.trim()) payload['quote'] = this.newCommentQuote.trim();
    if (this.newCommentSourceId) payload['attachment_source_id'] = this.newCommentSourceId;
    this.commentSaving.set(true);
    try {
      const res = await this.api.client.POST('/api/evaluations/{ref}/findings', {
        params: { path: { ref: id } },
        body: {
          category: this.newCommentCategory,
          verdict_kind: this.newCommentVerdict.trim() || 'note',
          payload,
          comment: this.newCommentText.trim(),
        },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not save review note'), 'error');
        return;
      }
      this.clearCommentForm();
      this.toast.show('Review note added', 'success');
      if (this.activeSlug()) await this.loadDossier(this.activeSlug());
    } finally {
      this.commentSaving.set(false);
    }
  }

  async checkFinding(findingId: string, verdict: 'confirm' | 'dismiss'): Promise<void> {
    const res = await this.api.client.POST('/api/evaluations/findings/{finding_id}/check', {
      params: { path: { finding_id: findingId } },
      body: { verdict, comment: '' },
    });
    if (res.error) {
      this.toast.show(extractError(res.error, 'Update failed'), 'error');
      return;
    }
    this.toast.show(verdict === 'confirm' ? 'Confirmed ✓' : 'Dismissed ✗', 'success');
    if (this.activeSlug()) await this.loadDossier(this.activeSlug());
  }

  readonly editingFinding = computed<Record<string, unknown> | null>(() => {
    const id = this.editingFindingId();
    if (!id) return null;
    return this.findings().find((f) => String(f['id']) === id) ?? null;
  });
  readonly confirmDiscardFindingNote = signal(false);
  private editingFindingOrigNote = '';

  startEditFindingNote(f: Record<string, unknown>): void {
    this.editingFindingId.set(String(f['id']));
    const initial = String(f['check_note'] || f['ai_comment'] || '');
    this.editingFindingNote = initial;
    this.editingFindingOrigNote = initial;
    this.confirmDiscardFindingNote.set(false);
  }

  cancelEditFindingNote(): void {
    if (this.savingFindingNote()) return;
    if (this.confirmDiscardFindingNote()) {
      this.discardFindingNoteEdits();
      return;
    }
    if (this.editingFindingNote.trim() !== this.editingFindingOrigNote.trim()) {
      this.confirmDiscardFindingNote.set(true);
      return;
    }
    this.discardFindingNoteEdits();
  }

  discardFindingNoteEdits(): void {
    this.confirmDiscardFindingNote.set(false);
    this.editingFindingId.set('');
    this.editingFindingNote = '';
    this.editingFindingOrigNote = '';
  }

  onFindingNoteKeydown(ev: KeyboardEvent, f: Record<string, unknown>): void {
    if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
      ev.preventDefault();
      void this.saveFindingNote(String(f['id']), String(f['check_state'] || 'unchecked'));
    }
  }

  async saveAndConfirmFindingNote(findingId: string): Promise<void> {
    if (this.savingFindingNote()) return;
    this.savingFindingNote.set(true);
    let patched = false;
    try {
      const note = this.editingFindingNote.trim();
      if (!note) {
        const patchRes = await this.api.client.PATCH('/api/evaluations/findings/{finding_id}', {
          params: { path: { finding_id: findingId } },
          body: { comment: '' },
        });
        if (patchRes.error) {
          this.toast.show(extractError(patchRes.error, 'Save note failed'), 'error');
          return;
        }
        patched = true;
      }
      const chkRes = await this.api.client.POST('/api/evaluations/findings/{finding_id}/check', {
        params: { path: { finding_id: findingId } },
        body: { verdict: 'confirm', comment: note },
      });
      if (chkRes.error) {
        this.toast.show(extractError(chkRes.error, 'Confirm failed'), 'error');
        if (patched && this.activeSlug()) await this.loadDossier(this.activeSlug());
        return;
      }
      this.discardFindingNoteEdits();
      this.toast.show('Review note saved and confirmed ✓', 'success');
      if (this.activeSlug()) await this.loadDossier(this.activeSlug());
    } finally {
      this.savingFindingNote.set(false);
    }
  }

  async saveFindingNote(findingId: string, prevState = ''): Promise<void> {
    if (this.savingFindingNote()) return;
    this.savingFindingNote.set(true);
    try {
      const res = await this.api.client.PATCH('/api/evaluations/findings/{finding_id}', {
        params: { path: { finding_id: findingId } },
        body: { comment: this.editingFindingNote.trim() },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Save review note failed'), 'error');
        return;
      }
      this.discardFindingNoteEdits();
      const updated = this.asRecord(res.data);
      const becameChecked =
        (prevState === 'unchecked' || prevState === 'expired') &&
        String(updated['check_state'] ?? '') === 'checked';
      this.toast.show(becameChecked ? 'Review note saved (confirmed)' : 'Review note updated', 'success');
      if (this.activeSlug()) await this.loadDossier(this.activeSlug());
    } finally {
      this.savingFindingNote.set(false);
    }
  }

  async deleteFinding(findingId: string): Promise<void> {
    if (this.deletingFindingId()) return;
    this.deletingFindingId.set(findingId);
    try {
      const res = await this.api.client.DELETE('/api/evaluations/findings/{finding_id}', {
        params: { path: { finding_id: findingId } },
      });
      this.confirmDeleteFindingId.set('');
      if (res.error) {
        this.toast.show(extractError(res.error, 'Delete failed'), 'error');
        return;
      }
      this.toast.show('Review note removed', 'info');
      if (this.activeSlug()) await this.loadDossier(this.activeSlug());
    } finally {
      this.deletingFindingId.set('');
    }
  }

  findingAttachmentTitle(f: Record<string, unknown>): string {
    const attId = String(this.asRecord(f['payload'])['attachment_source_id'] ?? '').trim();
    if (!attId) return '';
    const hit = this.attachments().find((a) => String(a['id'] ?? '') === attId);
    return hit ? String(hit['title'] || hit['slug'] || 'Attachment') : 'Attachment';
  }

  jumpToLocation(sourceId: string, page: unknown, line: unknown, quote?: unknown): void {
    const ms = this.asRecord(this.dossierData()?.['manuscript']);
    const isMain = String(ms['id'] ?? '') === sourceId && Boolean(ms['has_body']);
    const isAtt = this.attachments().some((a) => String(a['id'] ?? '') === sourceId);
    if (!isMain && !isAtt) {
      this.toast.show('Referenced document is not available in this dossier', 'info');
      return;
    }
    const curId = String(this.activeDoc()?.['id'] ?? '');
    if (sourceId !== curId) {
      this.annotations.set([]);
    }
    this.activeDocId.set(sourceId);
    const pgNum = Number(page ?? 0);
    const lnNum = Number(line ?? 0);
    const q = typeof quote === 'string' && quote.trim() ? quote.trim() : undefined;
    this.viewerJump.set({
      page: Number.isFinite(pgNum) && pgNum >= 1 ? Math.floor(pgNum) : null,
      line: Number.isFinite(lnNum) && lnNum >= 1 ? Math.floor(lnNum) : null,
      quote: q,
      seq: ++this.jumpSeq,
    });
  }

  jumpToAnnotation(ann: Record<string, unknown>): void {
    const target = buildAnnotationJumpTarget(ann, ++this.jumpSeq);
    if (target) this.viewerJump.set(target);
  }

  jumpToFinding(f: Record<string, unknown>): void {
    const ms = this.asRecord(this.dossierData()?.['manuscript']);
    const loc = extractFindingJumpLocator(f, String(ms['id'] ?? ''));
    if (loc) this.jumpToLocation(loc.sourceId, loc.page, loc.line, loc.quote);
  }

  jumpToFindingQuote(f: Record<string, unknown>, ex: FindingQuoteEntry): void {
    if (ex.key === 'cited_quote') {
      if (ex.citedSource) {
        this.cite.openSource(ex.citedSource, { quote: ex.text });
      } else {
        this.toast.show('Cited paper is not matched in your Research library', 'info');
      }
      return;
    }
    const ms = this.asRecord(this.dossierData()?.['manuscript']);
    const loc = extractFindingQuoteJumpLocator(f, ex, String(ms['id'] ?? ''));
    if (loc) this.jumpToLocation(loc.sourceId, loc.page, loc.line, loc.quote);
  }

  // ==================== GRADE & RUBRIC ====================
  async saveOverallGrade(): Promise<void> {
    if (this.saving()) return;
    const ev = this.asRecord(this.dossierData()?.['evaluation']);
    const id = String(ev['id'] ?? '');
    if (!id) return;
    this.saving.set(true);
    try {
      const res = await this.api.client.PATCH('/api/reviews/{ref}', {
        params: { path: { ref: id } },
        body: { overall_grade: this.overallGradeDraft.trim(), overall_comment: this.overallCommentDraft.trim() },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Save grade failed'), 'error');
        return;
      }
      this.gradeDirty.set(false);
      this.toast.show('Overall grade saved', 'success');
      if (this.activeSlug()) await this.loadDossier(this.activeSlug());
      void this.loadLists();
    } finally {
      this.saving.set(false);
    }
  }

  async selectRubric(rubricId: string): Promise<void> {
    this.selectedRubricId.set(rubricId);
    if (rubricId) writeStoredPreference(LAST_RUBRIC_KEY, rubricId);
    const ev = this.asRecord(this.dossierData()?.['evaluation']);
    const id = String(ev['id'] ?? '');
    if (!id) return;
    const res = await this.api.client.PATCH('/api/reviews/{ref}', {
      params: { path: { ref: id } },
      body: { rubric_id: rubricId || '' },
    });
    if (res.error) {
      this.toast.show(extractError(res.error, 'Could not bind rubric'), 'error');
      return;
    }
    if (this.activeSlug()) await this.loadDossier(this.activeSlug());
  }

  async applyOrSeedPresetOnDossier(templateKey: string): Promise<void> {
    if (this.saving()) return;
    const existing = this.rubrics().find((r) => String(r['slug'] ?? '') === templateKey);
    if (existing) {
      await this.selectRubric(String(existing['id'] ?? ''));
      return;
    }
    this.saving.set(true);
    try {
      const res = await this.api.client.POST('/api/rubrics/seed/{template_key}', {
        params: { path: { template_key: templateKey } },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not load preset'), 'error');
        return;
      }
      await this.loadLists();
      const created = this.asRecord(res.data);
      const rid = String(created['id'] ?? this.rubrics().find((r) => String(r['slug'] ?? '') === templateKey)?.['id'] ?? '');
      if (rid) await this.selectRubric(rid);
    } finally {
      this.saving.set(false);
    }
  }

  toggleInlineRubric(): void {
    const next = !this.inlineRubricOpen();
    this.inlineRubricOpen.set(next);
    if (next && this.inlineRbRows.length === 0) {
      this.inlineRbRows = [{ key: '', label: '', description: '' }];
    }
  }

  addInlineCriterionRow(): void {
    this.inlineRbRows = [...this.inlineRbRows, { key: '', label: '', description: '' }];
  }

  updateInlineCriterionRow(index: number, field: 'label' | 'description', value: string): void {
    this.inlineRbRows = this.inlineRbRows.map((row, idx) =>
      idx === index ? { ...row, [field]: value } : row,
    );
  }

  removeInlineCriterionRow(index: number): void {
    if (this.inlineRbRows.length <= 1) return;
    this.inlineRbRows = this.inlineRbRows.filter((_, idx) => idx !== index);
  }

  async createAndBindInlineRubric(): Promise<void> {
    if (this.saving()) return;
    const title = this.inlineRbTitle.trim();
    const scale = this.inlineRbScale.split(',').map((s) => s.trim()).filter(Boolean);
    const criteria = buildRubricCriteriaFromRows(this.inlineRbRows);
    if (!title || criteria.length === 0) {
      this.toast.show('Enter a title and at least one criterion', 'error');
      return;
    }
    const slug = nextUniqueRubricSlug(
      slugify(title, 48) || 'rubric',
      this.rubrics().map((r) => String(r['slug'] ?? '')),
    );
    this.saving.set(true);
    try {
      const res = await this.api.client.POST('/api/rubrics', { body: { slug, title, scale, criteria } });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Create rubric failed'), 'error');
        return;
      }
      this.inlineRbTitle = '';
      this.inlineRbRows = [{ key: '', label: '', description: '' }];
      this.inlineRubricOpen.set(false);
      await this.loadLists();
      const created = this.asRecord(res.data);
      const rid = String(created['id'] ?? this.rubrics().find((r) => String(r['slug'] ?? '') === slug)?.['id'] ?? '');
      if (rid) await this.selectRubric(rid);
      this.toast.show('Rubric created and bound', 'success');
    } finally {
      this.saving.set(false);
    }
  }

  isMarkOffScale(mark: string, scale: readonly string[]): boolean {
    return isOffScaleMark(mark, scale);
  }

  private savedRubricMarkRow(criterionKey: string): Record<string, unknown> | undefined {
    return this.rubricMarks().find((m) => String(m['criterion_key']) === criterionKey);
  }

  markDraft(criterionKey: string): string {
    const d = this.markDrafts();
    if (criterionKey in d) return d[criterionKey];
    const hit = this.savedRubricMarkRow(criterionKey);
    return hit ? String(hit['mark'] ?? '') : '';
  }

  setMarkDraft(criterionKey: string, val: string): void {
    this.markDrafts.update((m) => ({ ...m, [criterionKey]: val }));
  }

  markCommentDraft(criterionKey: string): string {
    const d = this.commentDrafts();
    if (criterionKey in d) return d[criterionKey];
    const hit = this.savedRubricMarkRow(criterionKey);
    return hit ? String(hit['comment'] ?? '') : '';
  }

  setMarkCommentDraft(criterionKey: string, val: string): void {
    this.commentDrafts.update((m) => ({ ...m, [criterionKey]: val }));
  }

  isCriterionDirty(criterionKey: string): boolean {
    const hit = this.savedRubricMarkRow(criterionKey);
    const savedMark = hit ? String(hit['mark'] ?? '') : '';
    const savedComment = hit ? String(hit['comment'] ?? '') : '';
    const curMark = this.markDraft(criterionKey).trim();
    const curComment = this.markCommentDraft(criterionKey).trim();
    return curMark !== savedMark.trim() || curComment !== savedComment.trim();
  }

  criterionStatus(criterionKey: string): CriterionSaveState {
    const hit = this.savedRubricMarkRow(criterionKey);
    return criterionRowStatus({
      saving: this.savingCriteria().has(criterionKey),
      dirty: this.isCriterionDirty(criterionKey),
      savedMark: hit ? String(hit['mark'] ?? '') : '',
      savedComment: hit ? String(hit['comment'] ?? '') : '',
    });
  }

  onRubricMarkSelectChange(criterionKey: string, val: string): void {
    this.setMarkDraft(criterionKey, val);
    void this.saveRubricMark(criterionKey, true);
  }

  onRubricNoteBlur(criterionKey: string): void {
    if (!this.isCriterionDirty(criterionKey)) return;
    void this.saveRubricMark(criterionKey, true);
  }

  async saveRubricMark(criterionKey: string, silent = false): Promise<void> {
    const ev = this.asRecord(this.dossierData()?.['evaluation']);
    const id = String(ev['id'] ?? '');
    if (!id) return;
    const sentMark = this.markDraft(criterionKey).trim();
    const sentComment = this.markCommentDraft(criterionKey).trim();
    const seq = (this.markSaveSeq[criterionKey] ?? 0) + 1;
    this.markSaveSeq[criterionKey] = seq;
    this.savingCriteria.update((s) => {
      const next = new Set(s);
      next.add(criterionKey);
      return next;
    });
    try {
      const res = await this.api.client.POST('/api/evaluations/{ref}/rubric-mark', {
        params: { path: { ref: id } },
        body: { criterion_key: criterionKey, mark: sentMark, comment: sentComment },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not save mark'), 'error');
        return;
      }
      // Update local rubric_marks optimistically if this is still the latest save for this criterion
      if (this.markSaveSeq[criterionKey] === seq) {
        this.dossierData.update((dd) => {
          if (!dd) return dd;
          const prevMarks = (dd['rubric_marks'] as Record<string, unknown>[] | undefined) ?? [];
          const idx = prevMarks.findIndex((m) => String(m['criterion_key']) === criterionKey);
          const nextRow = {
            ...(idx >= 0 ? prevMarks[idx] : { criterion_key: criterionKey }),
            mark: sentMark,
            comment: sentComment,
          };
          const nextMarks = idx >= 0
            ? prevMarks.map((m, i) => (i === idx ? nextRow : m))
            : [...prevMarks, nextRow];
          return { ...dd, rubric_marks: nextMarks };
        });
        // Only clear draft entries that still match what was sent (prevents wiping fast subsequent typing!)
        this.markDrafts.update((m) => {
          if (!(criterionKey in m) || m[criterionKey].trim() !== sentMark) return m;
          const next = { ...m };
          delete next[criterionKey];
          return next;
        });
        this.commentDrafts.update((m) => {
          if (!(criterionKey in m) || m[criterionKey].trim() !== sentComment) return m;
          const next = { ...m };
          delete next[criterionKey];
          return next;
        });
      }
      if (!silent) this.toast.show('Rubric mark saved', 'success');
      if (this.activeSlug()) void this.loadDossier(this.activeSlug(), true);
    } finally {
      if (this.markSaveSeq[criterionKey] === seq) {
        this.savingCriteria.update((s) => {
          if (!s.has(criterionKey)) return s;
          const next = new Set(s);
          next.delete(criterionKey);
          return next;
        });
      }
    }
  }

  // ==================== GRADING CHAT ====================
  openChatTab(): void {
    this.setActiveTab('chat');
    void this.ensureGradingChat();
  }

  toggleGradingHistory(ev: Event): void {
    ev.stopPropagation();
    this.checkMenuOpen.set(false);
    const next = !this.gradingHistoryOpen();
    this.gradingHistoryOpen.set(next);
    if (!next) this.confirmDeleteGradingChatId.set('');
  }

  private activateGradingChat(ch: Record<string, unknown>): void {
    const prevId = String(this.gradingChat()?.['id'] ?? '');
    const nextId = String(ch['id'] ?? '');
    this.gradingChat.set(ch);
    this.chatModel.set(String(ch['model'] ?? '').trim());
    this.chatThinking.set(String(ch['thinking'] ?? '').trim());
    if (nextId !== prevId) {
      this.chatStance.set('discuss');
      this.chatPropose.set(false);
      this.chatFullSource.set(false);
    }
    const sc = this.asRecord(ch['scope']);
    this.chatSmallModel.set(String(sc['small_model'] ?? '').trim());
    this.chatLinkedRefs.set(this.stringList(sc['linked_refs']));
    this.chatSearchLibrary.set(Boolean(sc['search_library']));
    this.chatLibraryCollections.set(this.stringList(sc['collections']));
    this.chatLibrarySources.set(this.stringList(sc['sources']));
    this.chatIncludeCurrentPage.set(Boolean(sc['include_current_page']));
    this.chatIncludeAnnotations.set(sc['include_annotations'] !== false);
    this.chatSelectedAnnotationIds.set(null);
    const rawPagesMap = sc['context_pages_by_doc'];
    if (rawPagesMap && typeof rawPagesMap === 'object' && !Array.isArray(rawPagesMap)) {
      const cleanMap: Record<string, number[]> = {};
      for (const [k, v] of Object.entries(rawPagesMap as Record<string, unknown>)) {
        if (Array.isArray(v)) {
          cleanMap[k] = v.map(Number).filter((p) => Number.isInteger(p) && p >= 1);
        }
      }
      this.chatContextPagesByDoc.set(cleanMap);
    } else if (nextId !== prevId) {
      this.chatContextPagesByDoc.set({});
    }
  }

  private syncGradingChatInList(updated: Record<string, unknown>, moveToTop = false): void {
    const cid = String(updated['id'] ?? '');
    if (!cid) return;
    this.gradingChats.update((list) => {
      const rest = list.filter((c) => String(c['id']) !== cid);
      if (moveToTop || rest.length === list.length) {
        return [updated, ...rest];
      }
      return list.map((c) => (String(c['id']) === cid ? updated : c));
    });
  }

  selectGradingChat(ch: Record<string, unknown>): void {
    if (this.gradingChatBusy()) return;
    this.gradingHistoryOpen.set(false);
    this.confirmDeleteGradingChatId.set('');
    this.activateGradingChat(ch);
  }

  async startNewGradingChat(silent = false, allowDuringDelete = false): Promise<void> {
    if (this.creatingGradingChat() || this.chatSending()) return;
    if (!allowDuringDelete && this.gradingChatBusy()) return;
    const ms = this.asRecord(this.dossierData()?.['manuscript']);
    const sid = String(ms['id'] ?? '');
    if (!sid) return;
    const seq = ++this.gradingChatSeq;
    this.creatingGradingChat.set(true);
    try {
      const created = await this.api.client.POST('/api/chats', {
        body: {
          kind: 'manuscript',
          title: `Grading: ${String(ms['title'] ?? sid)}`,
          source_id: sid,
          model: this.chatModel() || '',
          thinking: this.chatThinking() || '',
        },
      });
      if (seq !== this.gradingChatSeq || String(this.asRecord(this.dossierData()?.['manuscript'])['id'] ?? '') !== sid) return;
      if (created.error || !created.data) {
        this.toast.show(extractError(created.error, 'Could not start new chat'), 'error');
        return;
      }
      const ch = created.data as Record<string, unknown>;
      this.syncGradingChatInList(ch, true);
      this.activateGradingChat(ch);
      this.chatSelection.set('');
      this.gradingHistoryOpen.set(false);
      this.confirmDeleteGradingChatId.set('');
      if (!silent) this.toast.show('Started new chat', 'info');
    } catch {
      if (seq === this.gradingChatSeq) this.toast.show('Could not start new chat', 'error');
    } finally {
      if (seq === this.gradingChatSeq) this.creatingGradingChat.set(false);
    }
  }

  async deleteGradingChat(chatId: string): Promise<void> {
    if (!chatId || this.gradingChatBusy()) return;
    const slug = this.activeSlug();
    this.deletingGradingChatId.set(chatId);
    try {
      const res = await this.api.client.DELETE('/api/chats/{chat_id}', {
        params: { path: { chat_id: chatId } },
      });
      if (res.error) {
        this.toast.show('Could not delete chat', 'error');
        return;
      }
      this.ws.clearChatQueue(chatId);
      this.ws.setChatDraft(chatId, '');
      this.ws.setChatError(chatId, '');
      if (this.activeSlug() !== slug) return;
      this.confirmDeleteGradingChatId.set('');
      const remaining = this.gradingChats().filter((c) => String(c['id']) !== chatId);
      this.gradingChats.set(remaining);
      if (String(this.gradingChat()?.['id'] ?? '') === chatId) {
        if (remaining.length > 0) {
          this.activateGradingChat(remaining[0]);
        } else {
          this.gradingChat.set(null);
          await this.startNewGradingChat(true, true);
        }
      }
      this.toast.show('Chat deleted', 'info');
    } catch {
      this.toast.show('Could not delete chat', 'error');
    } finally {
      if (this.deletingGradingChatId() === chatId) this.deletingGradingChatId.set('');
    }
  }

  gradingChatLabel(ch: Record<string, unknown>): string {
    const msgs = (ch['messages'] as Record<string, unknown>[] | undefined) ?? [];
    const firstUser = msgs.find((m) => m['role'] === 'user' && String(m['content'] ?? '').trim());
    if (firstUser) {
      const clean = String(firstUser['content']).replace(/\s+/g, ' ').trim();
      return clean.length > 46 ? `${clean.slice(0, 45).trimEnd()}…` : clean;
    }
    const title = String(ch['title'] ?? '').trim();
    if (title && !title.startsWith('Grading:')) {
      return title.length > 46 ? `${title.slice(0, 45).trimEnd()}…` : title;
    }
    return 'New chat';
  }

  gradingChatMeta(ch: Record<string, unknown>): string {
    const msgs = (ch['messages'] as Record<string, unknown>[] | undefined) ?? [];
    const count = msgs.length;
    const msgLabel = count === 0 ? 'Empty' : `${count} ${count === 1 ? 'msg' : 'msgs'}`;
    const rawDate = String(ch['updated_at'] || ch['created_at'] || '');
    if (!rawDate) return msgLabel;
    const d = new Date(rawDate);
    if (Number.isNaN(d.getTime())) return msgLabel;
    const dt = d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    return `${msgLabel} · ${dt}`;
  }

  private ensureGradingChat(): Promise<void> {
    const ms = this.asRecord(this.dossierData()?.['manuscript']);
    const sid = String(ms['id'] ?? '');
    if (!sid) return Promise.resolve();
    const cur = this.gradingChat();
    if (cur && String(cur['source_id']) === sid) return Promise.resolve();
    const inFlight = this.ensureChatInFlight.get(sid);
    if (inFlight) return inFlight;
    const seq = ++this.gradingChatSeq;
    const run = (async () => {
      try {
        const list = await this.api.client.GET('/api/chats', { params: { query: { kind: 'manuscript', source_id: sid } } });
        if (seq !== this.gradingChatSeq || String(this.asRecord(this.dossierData()?.['manuscript'])['id'] ?? '') !== sid) return;
        const forDossier = ((list.data as Record<string, unknown>[]) ?? []).filter((c) => String(c['source_id']) === sid);
        this.gradingChats.set(forDossier);
        const existing = forDossier[0];
        if (existing) {
          this.activateGradingChat(existing);
          return;
        }
        const created = await this.api.client.POST('/api/chats', {
          body: { kind: 'manuscript', title: `Grading: ${String(ms['title'] ?? sid)}`, source_id: sid, model: this.chatModel() || '', thinking: this.chatThinking() || '' },
        });
        if (seq !== this.gradingChatSeq || String(this.asRecord(this.dossierData()?.['manuscript'])['id'] ?? '') !== sid) return;
        if (created.data) {
          const ch = created.data as Record<string, unknown>;
          this.gradingChats.set([ch]);
          this.activateGradingChat(ch);
        }
      } finally {
        this.ensureChatInFlight.delete(sid);
      }
    })();
    this.ensureChatInFlight.set(sid, run);
    return run;
  }

  private applyGradingChatPatch(slug: string, chatId: string, updated: Record<string, unknown>): void {
    if (this.activeSlug() !== slug) return;
    const cur = this.gradingChat();
    const isActive = Boolean(cur && String(cur['id']) === chatId);
    const merged = isActive && this.chatSending() && cur
      ? { ...cur, ...updated, messages: cur['messages'] }
      : updated;
    this.syncGradingChatInList(merged);
    if (isActive) {
      this.gradingChat.set(merged);
    }
  }

  async onChatModelChange(model: string): Promise<void> {
    const ch = this.gradingChat();
    const prev = this.chatModel();
    this.chatModel.set(model);
    if (!ch) return;
    const chatId = String(ch['id']);
    const slug = this.activeSlug();
    const res = await this.api.client.PATCH('/api/chats/{chat_id}', {
      params: { path: { chat_id: chatId } },
      body: { model },
    });
    if (res.error) {
      if (this.activeSlug() === slug && String(this.gradingChat()?.['id'] ?? '') === chatId) this.chatModel.set(prev);
      this.toast.show(extractError(res.error, 'Could not update chat model'), 'error');
      return;
    }
    if (res.data) this.applyGradingChatPatch(slug, chatId, res.data as Record<string, unknown>);
  }

  async onChatThinkingChange(thinking: string): Promise<void> {
    const ch = this.gradingChat();
    const prev = this.chatThinking();
    this.chatThinking.set(thinking);
    if (!ch) return;
    const chatId = String(ch['id']);
    const slug = this.activeSlug();
    const res = await this.api.client.PATCH('/api/chats/{chat_id}', {
      params: { path: { chat_id: chatId } },
      body: { thinking },
    });
    if (res.error) {
      if (this.activeSlug() === slug && String(this.gradingChat()?.['id'] ?? '') === chatId) this.chatThinking.set(prev);
      this.toast.show(extractError(res.error, 'Could not update thinking mode'), 'error');
      return;
    }
    if (res.data) this.applyGradingChatPatch(slug, chatId, res.data as Record<string, unknown>);
  }

  async onChatSearchLibraryChange(enabled: boolean): Promise<void> {
    const ch = this.gradingChat();
    const prev = this.chatSearchLibrary();
    this.chatSearchLibrary.set(enabled);
    if (!ch) return;
    const chatId = String(ch['id']);
    const slug = this.activeSlug();
    const sc = { ...this.asRecord(ch['scope']), search_library: enabled };
    const res = await this.api.client.PATCH('/api/chats/{chat_id}', {
      params: { path: { chat_id: chatId } },
      body: { scope: sc },
    });
    if (res.error) {
      if (this.activeSlug() === slug && String(this.gradingChat()?.['id'] ?? '') === chatId) this.chatSearchLibrary.set(prev);
      this.toast.show(extractError(res.error, 'Could not update library search setting'), 'error');
      return;
    }
    if (res.data) this.applyGradingChatPatch(slug, chatId, res.data as Record<string, unknown>);
  }

  async onChatLibraryScopeChange(sel: { collections: string[]; sources: string[] }): Promise<void> {
    const ch = this.gradingChat();
    const prevCols = this.chatLibraryCollections();
    const prevSrcs = this.chatLibrarySources();
    this.chatLibraryCollections.set(sel.collections);
    this.chatLibrarySources.set(sel.sources);
    if (!ch) return;
    const chatId = String(ch['id']);
    const slug = this.activeSlug();
    const sc = {
      ...this.asRecord(ch['scope']),
      search_library: this.chatSearchLibrary(),
      collections: sel.collections,
      sources: sel.sources,
    };
    const res = await this.api.client.PATCH('/api/chats/{chat_id}', {
      params: { path: { chat_id: chatId } },
      body: { scope: sc },
    });
    if (res.error) {
      if (this.activeSlug() === slug && String(this.gradingChat()?.['id'] ?? '') === chatId) {
        this.chatLibraryCollections.set(prevCols);
        this.chatLibrarySources.set(prevSrcs);
      }
      this.toast.show(extractError(res.error, 'Could not update library scope'), 'error');
      return;
    }
    if (res.data) this.applyGradingChatPatch(slug, chatId, res.data as Record<string, unknown>);
  }

  async onChatLinkedRefsChange(refs: string[]): Promise<void> {
    const ch = this.gradingChat();
    const prev = this.chatLinkedRefs();
    this.chatLinkedRefs.set(refs);
    if (!ch) return;
    const chatId = String(ch['id']);
    const slug = this.activeSlug();
    const sc = { ...this.asRecord(ch['scope']), linked_refs: refs };
    const res = await this.api.client.PATCH('/api/chats/{chat_id}', {
      params: { path: { chat_id: chatId } },
      body: { scope: sc },
    });
    if (res.error) {
      if (this.activeSlug() === slug && String(this.gradingChat()?.['id'] ?? '') === chatId) this.chatLinkedRefs.set(prev);
      this.toast.show(extractError(res.error, 'Could not update linked references'), 'error');
      return;
    }
    if (res.data) this.applyGradingChatPatch(slug, chatId, res.data as Record<string, unknown>);
  }

  private buildGradingChatScope(base: Record<string, unknown>): Record<string, unknown> {
    const next: Record<string, unknown> = {
      ...base,
      search_library: this.chatSearchLibrary(),
      collections: this.chatLibraryCollections(),
      sources: this.chatLibrarySources(),
      linked_refs: this.chatLinkedRefs(),
      include_current_page: this.chatIncludeCurrentPage(),
      context_pages_by_doc: this.chatContextPagesByDoc(),
      include_annotations: this.chatIncludeAnnotations(),
    };
    const sm = this.chatSmallModel().trim();
    if (sm) next['small_model'] = sm;
    else delete next['small_model'];
    return next;
  }

  async onChatSmallModelChange(model: string): Promise<void> {
    const ch = this.gradingChat();
    const prev = this.chatSmallModel();
    const next = model.trim();
    this.chatSmallModel.set(next);
    if (!ch) return;
    const chatId = String(ch['id']);
    const slug = this.activeSlug();
    const nextScope = this.buildGradingChatScope(this.asRecord(ch['scope']));
    this.gradingChat.set({ ...ch, scope: nextScope });
    try {
      const res = await this.api.client.PATCH('/api/chats/{chat_id}', {
        params: { path: { chat_id: chatId } },
        body: { scope: nextScope },
      });
      if (res.error) {
        if (this.activeSlug() === slug && String(this.gradingChat()?.['id'] ?? '') === chatId) {
          this.chatSmallModel.set(prev);
          this.gradingChat.set(ch);
        }
        this.toast.show(extractError(res.error, 'Could not save secondary model'), 'error');
        return;
      }
      if (res.data) {
        this.applyGradingChatPatch(slug, chatId, res.data as Record<string, unknown>);
      }
    } catch {
      if (this.activeSlug() === slug && String(this.gradingChat()?.['id'] ?? '') === chatId) {
        this.chatSmallModel.set(prev);
        this.gradingChat.set(ch);
      }
      this.toast.show('Could not save secondary model — network error', 'error');
    }
  }

  private async patchGradingChatScope(): Promise<void> {
    const ch = this.gradingChat();
    if (!ch) return;
    const chatId = String(ch['id']);
    const slug = this.activeSlug();
    const sc = this.buildGradingChatScope(this.asRecord(ch['scope']));
    this.gradingChat.set({ ...ch, scope: sc });
    try {
      const res = await this.api.client.PATCH('/api/chats/{chat_id}', {
        params: { path: { chat_id: chatId } },
        body: { scope: sc },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not save chat context'), 'error');
        return;
      }
      if (res.data) {
        this.applyGradingChatPatch(slug, chatId, res.data as Record<string, unknown>);
      }
    } catch {
      this.toast.show('Could not save chat context — network error', 'error');
    }
  }

  onChatIncludeCurrentPageChange(enabled: boolean): void {
    this.chatIncludeCurrentPage.set(enabled);
    void this.patchGradingChatScope();
  }

  onChatContextPagesChange(pages: number[]): void {
    const did = String(this.activeDoc()?.['id'] ?? '');
    if (!did) return;
    const nextMap = { ...this.chatContextPagesByDoc(), [did]: pages };
    this.chatContextPagesByDoc.set(nextMap);
    void this.patchGradingChatScope();
  }

  onChatIncludeAnnotationsChange(enabled: boolean): void {
    this.chatIncludeAnnotations.set(enabled);
    void this.patchGradingChatScope();
  }

  onGradingChatUpdated(updated: Record<string, unknown>): void {
    const cid = String(updated['id'] ?? '');
    if (!cid) return;
    this.syncGradingChatInList(updated);
    if (String(this.gradingChat()?.['id'] ?? '') === cid) {
      this.gradingChat.set(updated);
    }
  }

  async onViewerAddPageToChat(ev: { sourceId: string; page: number | null }): Promise<void> {
    const slug = this.activeSlug();
    this.panelOpen.set(true);
    this.setActiveTab('chat');
    await this.ensureGradingChat();
    if (this.activeSlug() !== slug) return;
    const doc = this.activeDoc();
    if (ev.page !== null && ev.page >= 1 && ev.sourceId) {
      const cur = this.chatContextPagesByDoc()[ev.sourceId] ?? [];
      if (!cur.includes(ev.page)) {
        if (cur.length >= 12) {
          this.toast.show('Up to 12 whole pages can be pinned at once — remove one first.', 'info');
          return;
        }
        const next = [...cur, ev.page].sort((a, b) => a - b);
        const nextMap = { ...this.chatContextPagesByDoc(), [ev.sourceId]: next };
        this.chatContextPagesByDoc.set(nextMap);
        void this.patchGradingChatScope();
        const lbl = doc ? formatPageRef(doc, ev.page) : `p. ${ev.page}`;
        this.toast.show(`Added ${lbl} to chat context`, 'info');
      } else {
        const lbl = doc ? formatPageRef(doc, ev.page) : `p. ${ev.page}`;
        this.toast.show(`${lbl} is already in chat context`, 'info');
      }
    } else {
      this.onChatIncludeCurrentPageChange(true);
      this.toast.show('Document text added to chat context', 'info');
    }
  }

  async sendGradingChatTurn(ev: ChatSendEvent): Promise<void> {
    const ch = this.gradingChat();
    if (!ch || this.chatSending()) return;
    const chatId = String(ch['id']);
    const slug = this.activeSlug();
    const seq = ++this.gradingTurnSeq;
    const prevMsgs = (ch['messages'] as Record<string, unknown>[] | undefined) ?? [];
    const selText = (ev.selection !== undefined ? ev.selection : this.chatSelection()).trim();
    if (ev.selection === undefined && selText) this.chatSelection.set('');
    this.gradingChat.set({ ...ch, messages: [...prevMsgs, { role: 'user', content: ev.content, stance: ev.stance }] });
    this.chatSending.set(true);
    try {
      const doc = this.activeDoc();
      const res = await this.api.client.POST('/api/chats/{chat_id}/turn', {
        params: { path: { chat_id: chatId } },
        body: {
          content: ev.content,
          propose: ev.propose,
          model: ev.model || null,
          small_model: ev.smallModel ?? '',
          thinking: ev.thinking,
          linked_refs: ev.searchLibrary && ev.linkedRefs.length > 0 ? ev.linkedRefs : null,
          stance: ev.stance || 'discuss',
          full_source: ev.fullSource,
          search_library: ev.searchLibrary,
          library_collections: ev.libraryCollections,
          library_sources: ev.librarySources,
          reader_context: {
            source_id: doc ? String(doc['id'] || '') : '',
            page: doc && Number(doc['pages'] || 0) > 0 ? this.viewerPage() : null,
            section: doc ? String(doc['title'] || doc['slug']) : '',
            selection: selText,
            include_current_page: ev.includeCurrentPage,
            pages: ev.contextPages,
            include_annotations: ev.includeAnnotations,
            annotation_ids: ev.selectedAnnotationIds,
          },
        },
      });
      const stillActive = seq === this.gradingTurnSeq && String(this.gradingChat()?.['id'] ?? '') === chatId;
      if (res.error) {
        if (stillActive) this.gradingChat.set(ch);
        if (this.ws.queuedChatMessages(chatId).length > 0) this.ws.setChatQueuePaused(chatId, true);
        const errMsg = extractError(res.error, 'Chat failed');
        this.ws.setChatError(chatId, errMsg);
        this.toast.show(errMsg, 'error');
        return;
      }
      if (res.data && this.activeSlug() === slug) {
        const updated = res.data as Record<string, unknown>;
        this.syncGradingChatInList(updated, true);
        if (stillActive) this.gradingChat.set(updated);
      }
    } catch {
      if (seq === this.gradingTurnSeq && String(this.gradingChat()?.['id'] ?? '') === chatId) {
        this.gradingChat.set(ch);
      }
      if (this.ws.queuedChatMessages(chatId).length > 0) this.ws.setChatQueuePaused(chatId, true);
      this.ws.setChatError(chatId, 'Chat failed — network error');
      this.toast.show('Chat failed — network error', 'error');
    } finally {
      this.ws.markChatInactive(chatId);
      if (seq === this.gradingTurnSeq) this.chatSending.set(false);
    }
  }

  async stopGradingChat(): Promise<void> {
    const ch = this.gradingChat();
    if (!ch) return;
    const cid = String(ch['id']);
    try {
      await this.api.client.POST('/api/chats/{chat_id}/stop', { params: { path: { chat_id: cid } } });
    } catch {
      this.toast.show('Could not stop chat', 'error');
    }
  }

  // ==================== HELPERS ====================
  asRecord(v: unknown): Record<string, unknown> {
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  }

  stringList(v: unknown): string[] {
    return Array.isArray(v) ? v.map(String) : [];
  }

  docTypeLabel(t: unknown): string {
    return DOC_TYPE_LABELS[String(t ?? 'manuscript')] ?? String(t ?? 'Manuscript');
  }

  categoryLabel(c: unknown): string {
    return CATEGORY_LABELS[String(c ?? '')] ?? String(c ?? '');
  }

  rubricScale(rb: Record<string, unknown>): string[] {
    return (rb['scale'] as string[] | undefined) ?? [];
  }

  rubricCriteria(rb: Record<string, unknown>): Array<{ key: string; label: string; description?: string }> {
    return ((rb['criteria'] as Record<string, unknown>[] | undefined) ?? []).map((c) => ({
      key: String(c['key'] ?? ''),
      label: String(c['label'] || c['title'] || c['key'] || ''),
      description: c['description'] ? String(c['description']) : undefined,
    }));
  }

  findingPage(f: Record<string, unknown>): number | null {
    const p = this.asRecord(f['payload'])['page'];
    return p ? Number(p) : null;
  }

  formatDocPage(doc: Record<string, unknown> | null | undefined, pg: number): string {
    return formatPageRef(doc, pg);
  }

  formatFindingPage(f: Record<string, unknown>): string {
    const pg = this.findingPage(f);
    if (!pg) return '';
    const p = this.asRecord(f['payload']);
    const attId = String(p['attachment_source_id'] ?? '').trim();
    const hasManuscriptQuote = Boolean(
      (typeof p['thesis_quote'] === 'string' && p['thesis_quote'].trim()) ||
      (typeof p['claim_quote'] === 'string' && p['claim_quote'].trim()) ||
      (typeof p['quote'] === 'string' && p['quote'].trim() && typeof p['material_quote'] === 'string' && p['material_quote'].trim()),
    );
    const ms = this.asRecord(this.dossierData()?.['manuscript']);
    const targetDoc =
      !hasManuscriptQuote && attId
        ? this.attachments().find((a) => String(a['id'] ?? '') === attId)
        : ms;
    return formatPageRef(targetDoc, pg);
  }

  describePageNumbering(src: Record<string, unknown>): string {
    return describePageNumbering(src);
  }

  hasPdfPageLabels(src: Record<string, unknown>): boolean {
    return sourcePdfPageLabels(src).length > 0;
  }

  isViewingMainManuscript(): boolean {
    const msId = String(this.asRecord(this.dossierData()?.['manuscript'])['id'] ?? '');
    const docId = String(this.activeDoc()?.['id'] ?? '');
    return Boolean(msId && docId === msId);
  }

  setMetaPageAnchor(pdfPage: number, refPage: number): void {
    this.metaPageOffsetActive = true;
    this.metaPdfAnchor = Math.max(1, Math.floor(Number(pdfPage) || 1));
    this.metaRefAnchor = Math.max(1, Math.floor(Number(refPage) || 1));
    this.markMetaDirty();
  }

  clearMetaPageAnchor(): void {
    this.metaPageOffsetActive = false;
    this.metaPdfAnchor = 1;
    this.metaRefAnchor = 1;
    this.markMetaDirty();
  }

  findingLine(f: Record<string, unknown>): number | null {
    const l = this.asRecord(f['payload'])['line'];
    return l ? Number(l) : null;
  }

  findingQuotes(f: Record<string, unknown>): FindingQuoteEntry[] {
    const p = this.asRecord(f['payload']);
    const out: FindingQuoteEntry[] = [];
    for (const [k, lbl] of [
      ['thesis_quote', 'Manuscript'],
      ['claim_quote', 'Manuscript'],
      ['quote', 'Passage'],
      ['result_quote', 'Own results'],
      ['material_quote', 'Attached material'],
    ] as const) {
      if (typeof p[k] === 'string' && String(p[k]).trim()) {
        out.push({ key: k, label: lbl, text: String(p[k]).trim() });
      }
    }
    if (typeof p['cited_quote'] === 'string' && String(p['cited_quote']).trim()) {
      const citedRef = String(
        p['cited_source_id'] || p['cited_source'] || (f['category'] === 'cited_claims' ? (p['source_id'] ?? '') : ''),
      ).trim();
      out.push({
        key: 'cited_quote',
        label: 'Cited paper',
        text: String(p['cited_quote']).trim(),
        citedSource: citedRef || undefined,
      });
    }
    return out;
  }
}

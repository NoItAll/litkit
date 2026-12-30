import { Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { map } from 'rxjs';
import { ApiService } from '../../core/api.service';
import { CiteModalService } from '../../core/cite-modal.service';
import { EventsService, watchEventsTables } from '../../core/events.service';
import { formatPageRef } from '../../core/page-labels';
import { ToastService } from '../../core/toast.service';
import { downloadTextFile, extractError, runMutation } from '../../core/ui-utils';
import { WorkspaceStateService } from '../../core/workspace-state.service';
import { ExportMenuComponent } from '../../shared/export-menu.component';
import { ModelPickerComponent } from '../../shared/model-picker.component';
import { CodeInspectorPaneComponent } from './code-inspector-pane.component';
import { CodebookTreePaneComponent } from './codebook-tree-pane.component';
import {
  type AssignFilter,
  CODING_OFFLINE_AGENT_TOOLTIP,
  CODING_SSE_TABLES,
  type CodingMode,
  type CodingView,
  buildCodingMatrixCsv,
  buildPassageReaderParams,
  compareAssignmentsByLocator,
  computeCodeDeleteImpact,
  computeRejectedNodeIds,
  csvEscapeCell,
  extractFirstLineNumber,
  filterCodeTreeNodes,
  matchesPassageFilters,
} from './coding-helpers';
import { CodingMatrixPaneComponent } from './coding-matrix-pane.component';

export {
  CODING_OFFLINE_AGENT_TOOLTIP,
  buildCodingMatrixCsv,
  buildPassageReaderParams,
  compareAssignmentsByLocator,
  computeCodeDeleteImpact,
  computeRejectedNodeIds,
  csvEscapeCell,
  extractFirstLineNumber,
  filterCodeTreeNodes,
  matchesPassageFilters,
};

@Component({
  selector: 'lk-coding',
  standalone: true,
  imports: [
    FormsModule,
    ExportMenuComponent,
    ModelPickerComponent,
    CodebookTreePaneComponent,
    CodeInspectorPaneComponent,
    CodingMatrixPaneComponent,
  ],
  template: `
    <div class="coding-shell">
      <aside class="cb-sidebar" aria-label="Codebooks">
        <div class="row between mb-sm">
          <h1 class="side-title">Coding</h1>
          <button type="button" class="primary sm" (click)="createOpen.set(!createOpen())">
            {{ createOpen() ? 'Close' : '+ Codebook' }}
          </button>
        </div>

        @if (createOpen()) {
          <form class="card stack sub-form mb-sm" (ngSubmit)="createCodebook()">
            <label class="field">
              <span class="label">Codebook title</span>
              <input
                type="text"
                [(ngModel)]="newCbTitle"
                name="cbTitle"
                placeholder="e.g. Shift-work interviews"
                required
              />
            </label>
            <label class="field">
              <span class="label">Description (optional)</span>
              <textarea
                [(ngModel)]="newCbDesc"
                name="cbDesc"
                rows="2"
                placeholder="Research focus or coding guidelines…"
              ></textarea>
            </label>
            <button type="submit" class="primary sm" [disabled]="!newCbTitle.trim() || creatingCb()">
              {{ creatingCb() ? 'Creating…' : 'Create Codebook' }}
            </button>
          </form>
        }

        @if (codebooks().length === 0) {
          <div class="empty">
            No codebooks yet. Create one to start hierarchical qualitative coding (up to 3 tiers, leaf-only).
          </div>
        } @else {
          <div class="cb-list" role="listbox" aria-label="Codebooks list">
            @for (cb of codebooks(); track String(cb['id'])) {
              <button
                type="button"
                role="option"
                class="cb-item"
                [class.active]="activeCodebook()?.['id'] === cb['id']"
                [attr.aria-selected]="activeCodebook()?.['id'] === cb['id']"
                [title]="String(cb['title'])"
                (click)="selectCodebook(String(cb['slug']))"
              >
                <div class="row between nowrap-row">
                  <span class="cb-item-title">{{ cb['title'] }}</span>
                  @if (pendingCodebookCount(cb) > 0) {
                    <span class="pending-pill" title="Pending AI codes and codings to review">○ {{ pendingCodebookCount(cb) }}</span>
                  }
                </div>
                <span class="muted mono sub-meta">
                  {{ cb['leaf_count'] ?? 0 }} leaf · {{ cb['assignment_count'] ?? 0 }} coded · {{ cb['source_count'] ?? 0 }} src
                </span>
              </button>
            }
          </div>
        }
      </aside>

      <section class="cb-main">
        @if (activeCodebook(); as cb) {
          <header class="cb-header">
            <div class="row between wrap">
              <div>
                <h2 class="cb-title">{{ cb['title'] }}</h2>
                <div class="muted mono sub-meta">
                  {{ cb['slug'] }} · {{ cbStats(cb)['node_count'] }} codes ({{ cbStats(cb)['leaf_count'] }} leaf) ·
                  depth {{ cbStats(cb)['max_depth'] }}/3 · {{ cbStats(cb)['assignment_count'] }} passages ·
                  {{ cbStats(cb)['source_count'] }} sources
                </div>
                @if (cb['description']) {
                  <p class="cb-desc muted">{{ cb['description'] }}</p>
                }
              </div>

              <div class="row wrap">
                <div class="seg" role="group" aria-label="Codebook view">
                  <button type="button" [class.active]="viewMode() === 'tree'" (click)="setViewMode('tree')">Tree</button>
                  <button type="button" [class.active]="viewMode() === 'matrix'" (click)="setViewMode('matrix')">Matrix</button>
                </div>
                <button type="button" class="sm" (click)="startEditCodebook(cb)">
                  {{ editingCb() ? 'Close Edit' : 'Edit' }}
                </button>
                <lk-export-menu kind="codebook" [entityId]="String(cb['id'])" [includeCsv]="true" [compact]="true" />
                @if (!confirmDeleteCb()) {
                  <button type="button" class="ghost sm danger-text" (click)="confirmDeleteCb.set(true)">Delete</button>
                }
              </div>
            </div>

            @if (confirmDeleteCb()) {
              <div class="delete-confirm-box row between wrap" role="alert">
                <span>
                  Delete codebook <strong>“{{ cb['title'] }}”</strong> with
                  <strong>{{ cbStats(cb)['node_count'] }}</strong> code(s) and
                  <strong>{{ cbStats(cb)['assignment_count'] }}</strong> coded passage(s)?
                  This cannot be undone.
                </span>
                <div class="row nowrap">
                  <button type="button" class="danger sm" [disabled]="mutating()" (click)="deleteCodebook(String(cb['id']))">
                    Confirm delete
                  </button>
                  <button type="button" class="ghost sm" [disabled]="mutating()" (click)="confirmDeleteCb.set(false)">
                    Cancel
                  </button>
                </div>
              </div>
            }

            @if (editingCb()) {
              <form class="card stack sub-form" (ngSubmit)="saveEditCodebook(cb)">
                <label class="field">
                  <span class="label">Codebook title</span>
                  <input type="text" [(ngModel)]="editCbTitle" name="editCbTitle" required />
                </label>
                <label class="field">
                  <span class="label">Description (optional)</span>
                  <textarea [(ngModel)]="editCbDesc" name="editCbDesc" rows="2" placeholder="Research focus or coding guidelines…"></textarea>
                </label>
                <div class="row between">
                  <button type="button" class="ghost sm" (click)="editingCb.set(false)">Cancel</button>
                  <button type="submit" class="primary sm" [disabled]="!editCbTitle.trim() || savingCb()">
                    {{ savingCb() ? 'Saving…' : 'Save Codebook' }}
                  </button>
                </div>
              </form>
            }

            <div class="ai-bar row between wrap">
              <div class="row wrap">
                <span class="ai-bar-lbl">AI Coding (<span class="mono">/code</span>)</span>
                <div class="seg" role="group" aria-label="AI coding mode">
                  <button
                    type="button"
                    [class.active]="aiMode() === 'deductive'"
                    (click)="aiMode.set('deductive')"
                    title="Reuse existing leaf codes only (never propose new codes)"
                  >
                    Deductive
                  </button>
                  <button
                    type="button"
                    [class.active]="aiMode() === 'style-guided'"
                    (click)="aiMode.set('style-guided')"
                    title="Follow your hierarchy, definitions & examples; propose new leaf codes only when needed"
                  >
                    Style-guided
                  </button>
                  <button
                    type="button"
                    [class.active]="aiMode() === 'hybrid'"
                    (click)="aiMode.set('hybrid')"
                    title="Apply existing codes and discover emergent themes up to 3 tiers"
                  >
                    Hybrid
                  </button>
                </div>

                <select
                  class="scope-sel"
                  [ngModel]="aiTarget()"
                  (ngModelChange)="aiTarget.set($event)"
                  name="aiTarget"
                  aria-label="Sources to code"
                >
                  <option value="">All transcripts / sources</option>
                  @if (studies().length > 0) {
                    <optgroup label="Studies">
                      @for (st of studies(); track String(st['id'])) {
                        <option [value]="'study:' + st['name']">Study: {{ st['name'] }} ({{ st['source_count'] }})</option>
                      }
                    </optgroup>
                  }
                  @if (collections().length > 0) {
                    <optgroup label="Collections">
                      @for (col of collections(); track String(col['id'])) {
                        <option [value]="'col:' + col['name']">Collection: {{ col['name'] }}</option>
                      }
                    </optgroup>
                  }
                  @if (sources().length > 0) {
                    <optgroup label="Single source">
                      @for (s of sources(); track String(s['id'])) {
                        <option [value]="'src:' + s['slug']">{{ s['kind'] === 'transcript' ? 'Transcript' : 'Paper' }}: {{ s['title'] }}</option>
                      }
                    </optgroup>
                  }
                </select>
              </div>

              <div class="row">
                <lk-model-picker
                  [model]="aiModel()"
                  [disabled]="!wsState.online() || runningAi()"
                  (modelChange)="aiModel.set($event)"
                />
                <button
                  type="button"
                  class="primary sm"
                  [disabled]="!wsState.online() || runningAi()"
                  [title]="wsState.online() ? 'Run AI coding (/code)' : offlineAgentTooltip"
                  (click)="runAiCoding(cb)"
                >
                  {{ runningAi() ? 'Starting…' : 'Run /code' }}
                </button>
              </div>
            </div>
          </header>

          @if (viewMode() === 'tree') {
            <div class="tree-split">
              <lk-codebook-tree-pane
                [totalNodeCount]="cbNodes(cb).length"
                [filteredNodes]="filteredTreeNodes()"
                [selectedNodeId]="selectedNodeId()"
                [codeSearch]="codeSearch()"
                [addingRoot]="addingUnderParent() === '__ROOT__'"
                [rootName]="addNodeName"
                [rootDef]="addNodeDef"
                [mutating]="mutating()"
                (codeSearchChange)="codeSearch.set($event)"
                (selectNode)="selectNode($event)"
                (openAddRoot)="openAddNode(null)"
                (cancelAddRoot)="cancelAddNode()"
                (rootNameChange)="addNodeName = $event"
                (rootDefChange)="addNodeDef = $event"
                (addRootNode)="submitRootNodeFromChild(String(cb['id']), $event)"
              />

              <lk-code-inspector-pane
                [node]="selectedNode()"
                [mutating]="mutating()"
                [confirmDeleteNodeId]="confirmDeleteNodeId()"
                [deleteImpact]="selectedNodeDeleteImpact()"
                [otherLeafNodesForSelected]="selectedOtherLeafNodes()"
                [otherLeafNodesFn]="otherLeafNodesBound"
                [validParents]="selectedValidParents()"
                [formatLocatorFn]="formatLocatorBound"
                [editingNodeId]="editingNodeId()"
                [editNodeName]="editNodeName"
                [editNodeDef]="editNodeDef"
                [editNodeParent]="editNodeParent"
                [addingUnderParent]="addingUnderParent()"
                [addNodeName]="addNodeName"
                [addNodeDef]="addNodeDef"
                [migrateParentQuotes]="migrateParentQuotes"
                [mergeOpen]="mergeOpen()"
                [mergeTargetId]="mergeTargetId"
                [assignFilter]="assignFilter()"
                [sourceFilterId]="sourceFilterId()"
                [sourceFilterLabel]="sourceFilterId() ? sourceLabelById(sourceFilterId()) : ''"
                [passageSearch]="passageSearch()"
                [studyFilter]="studyFilter()"
                [speakerFilter]="speakerFilter()"
                [hasPassageFilters]="hasPassageFilters()"
                [availablePassageSources]="availablePassageSources()"
                [availablePassageStudies]="availablePassageStudies()"
                [availablePassageSpeakers]="availablePassageSpeakers()"
                [visibleAssignments]="visibleAssignments()"
                [pendingCount]="pendingInVisible().length"
                [activeQuoteCount]="activeQuoteIdsInVisible().length"
                [synthOpen]="synthOpen()"
                [synthStatement]="synthStatement"
                [rejectingKey]="rejectingKey()"
                [rejectReason]="rejectReason"
                [confirmUnassignKey]="confirmUnassignKey()"
                (checkNode)="checkNode(String(cb['id']), $event.codeId, $event.verdict)"
                (openAddChild)="openAddNode($event)"
                (cancelAddChild)="cancelAddNode()"
                (submitAddChild)="submitAddNode(String(cb['id']), $event)"
                (addNodeNameChange)="addNodeName = $event"
                (addNodeDefChange)="addNodeDef = $event"
                (migrateParentQuotesChange)="migrateParentQuotes = $event"
                (startEditNode)="startEditNode($event)"
                (cancelEditNode)="editingNodeId.set('')"
                (saveEditNode)="saveEditNode(String(cb['id']), $event)"
                (editNodeNameChange)="editNodeName = $event"
                (editNodeDefChange)="editNodeDef = $event"
                (editNodeParentChange)="editNodeParent = $event"
                (toggleMerge)="toggleMerge()"
                (cancelMerge)="cancelMerge()"
                (submitMerge)="submitMerge(String(cb['id']), $event)"
                (mergeTargetIdChange)="mergeTargetId = $event"
                (confirmDeleteNodeChange)="confirmDeleteNodeId.set($event)"
                (deleteNode)="deleteNode(String(cb['id']), $event)"
                (assignFilterChange)="assignFilter.set($event)"
                (sourceFilterChange)="sourceFilterId.set($event)"
                (passageSearchChange)="passageSearch.set($event)"
                (studyFilterChange)="studyFilter.set($event)"
                (speakerFilterChange)="speakerFilter.set($event)"
                (clearPassageFilters)="clearPassageFilters()"
                (approveAllVisible)="approveAllVisible(String(cb['id']))"
                (toggleSynth)="synthOpen.set(!synthOpen())"
                (closeSynth)="synthOpen.set(false)"
                (synthStatementChange)="synthStatement = $event"
                (createFinding)="createFindingFromCode($event)"
                (openPassageInReader)="openPassageInReader($event)"
                (checkAssignment)="checkSingleAssignment(String(cb['id']), $event.codeId, $event.quoteId, $event.verdict)"
                (startRejectAssignment)="startRejectAssignment($event)"
                (cancelRejectAssignment)="rejectingKey.set('')"
                (rejectReasonChange)="rejectReason = $event"
                (confirmRejectAssignment)="confirmRejectAssignment(String(cb['id']), $event.codeId, $event.quoteId)"
                (moveAssignment)="moveAssignmentTo(String(cb['id']), $event.fromCodeId, $event.quoteId, $event.selectEl)"
                (confirmUnassignChange)="confirmUnassignKey.set($event)"
                (unassign)="unassign(String(cb['id']), $event.codeId, $event.quoteId)"
              />
            </div>
          } @else {
            <lk-coding-matrix-pane
              [sources]="matrixSources(cb)"
              [rows]="matrixRows(cb)"
              (exportCsv)="exportMatrixCsv(cb)"
              (openSource)="openSourceInReader($event)"
              (jumpCell)="jumpFromMatrix($event.codeId, $event.sourceId)"
            />
          }
        } @else {
          <div class="empty-center">
            <h2>Qualitative Coding</h2>
            <p class="muted">
              Create a codebook on the left to build a 1–3 tier hierarchy (leaf-only coding), code interview transcripts or
              sources in the Reader, or launch AI coding with <span class="mono">/code</span> in deductive, style-guided, or hybrid mode.
            </p>
          </div>
        }
      </section>
    </div>
  `,
  styles: [`
    :host { display: block; height: 100%; min-height: 0; }
    .coding-shell {
      display: grid;
      grid-template-columns: 270px minmax(0, 1fr);
      height: 100%;
      min-height: 0;
    }
    .cb-sidebar {
      border-right: 1px solid var(--border);
      background: var(--surface);
      padding: 1rem 0.85rem;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
    }
    .side-title { font-size: 1.15rem; margin: 0; }
    .cb-list { display: flex; flex-direction: column; gap: 4px; }
    .cb-item {
      display: flex;
      flex-direction: column;
      align-items: stretch;
      gap: 2px;
      text-align: left;
      padding: 0.55rem 0.65rem;
      border: 1px solid transparent;
      border-radius: var(--radius-sm);
      background: transparent;
      color: var(--text);
    }
    .cb-item:hover { background: var(--surface-2); }
    .cb-item.active { background: var(--accent-soft); border-color: var(--accent); }
    .cb-item-title {
      font-weight: 600;
      font-size: 0.88rem;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      min-width: 0;
    }
    .nowrap-row { flex-wrap: nowrap; min-width: 0; }
    .pending-pill {
      font-family: var(--font-mono);
      font-size: 0.7rem;
      padding: 0.05rem 0.35rem;
      border-radius: 999px;
      background: var(--warn-bg);
      color: var(--warn-fg);
      flex: 0 0 auto;
    }

    .cb-main {
      display: flex;
      flex-direction: column;
      min-width: 0;
      min-height: 0;
      overflow: hidden;
    }
    .cb-header {
      padding: 0.9rem 1.25rem 0.75rem;
      border-bottom: 1px solid var(--border);
      background: var(--surface);
      display: flex;
      flex-direction: column;
      gap: 0.65rem;
    }
    .cb-title { margin: 0; font-size: 1.2rem; }
    .cb-desc { margin: 0.25rem 0 0; font-size: 0.84rem; }
    .delete-confirm-box {
      padding: 0.55rem 0.75rem;
      border: 1px solid var(--danger-fg);
      border-radius: var(--radius-sm);
      background: var(--danger-bg);
      color: var(--danger-fg);
      font-size: 0.84rem;
      gap: 0.5rem;
    }
    .ai-bar {
      padding: 0.5rem 0.75rem;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      gap: 0.5rem;
    }
    .ai-bar-lbl { font-size: 0.8rem; font-weight: 600; color: var(--muted); }
    .scope-sel { max-width: 240px; font-size: 0.82rem; }

    .tree-split {
      flex: 1 1 auto;
      min-height: 0;
      display: grid;
      grid-template-columns: minmax(280px, 38%) minmax(0, 1fr);
      overflow: hidden;
    }

    .empty-center { max-width: 480px; margin: 4rem auto; text-align: center; padding: 1.5rem; }
    .sub-form { padding: 0.7rem; gap: 0.5rem; }
    .wrap { flex-wrap: wrap; }
  `],
})
export class CodingComponent {
  private readonly api = inject(ApiService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly events = inject(EventsService);
  private readonly toast = inject(ToastService);
  readonly wsState = inject(WorkspaceStateService);
  readonly cite = inject(CiteModalService);

  readonly String = String;
  readonly Number = Number;
  readonly offlineAgentTooltip = CODING_OFFLINE_AGENT_TOOLTIP;

  readonly routeSlug = toSignal(this.route.paramMap.pipe(map((p) => p.get('slug') ?? '')), { initialValue: '' });
  private readonly queryParamMap = toSignal(this.route.queryParamMap);

  readonly codebooks = signal<Record<string, unknown>[]>([]);
  readonly activeCodebook = signal<Record<string, unknown> | null>(null);
  readonly sources = signal<Record<string, unknown>[]>([]);
  readonly studies = signal<Record<string, unknown>[]>([]);
  readonly collections = signal<Record<string, unknown>[]>([]);

  readonly viewMode = signal<CodingView>('tree');
  readonly selectedNodeId = signal('');
  readonly assignFilter = signal<AssignFilter>('active');
  readonly sourceFilterId = signal('');
  readonly codeSearch = signal('');
  readonly passageSearch = signal('');
  readonly speakerFilter = signal('');
  readonly studyFilter = signal('');

  readonly createOpen = signal(false);
  readonly creatingCb = signal(false);
  newCbTitle = '';
  newCbDesc = '';
  readonly editingCb = signal(false);
  readonly savingCb = signal(false);
  editCbTitle = '';
  editCbDesc = '';
  readonly confirmDeleteCb = signal(false);

  readonly aiMode = signal<CodingMode>('style-guided');
  readonly aiTarget = signal('');
  readonly aiModel = signal('');
  readonly runningAi = signal(false);

  readonly addingUnderParent = signal<string | null>(null);
  private readonly addNodeNameSig = signal('');
  private readonly addNodeDefSig = signal('');
  get addNodeName(): string {
    return this.addNodeNameSig();
  }
  set addNodeName(v: string) {
    this.addNodeNameSig.set(v);
  }
  get addNodeDef(): string {
    return this.addNodeDefSig();
  }
  set addNodeDef(v: string) {
    this.addNodeDefSig.set(v);
  }
  migrateParentQuotes = false;

  readonly editingNodeId = signal('');
  editNodeName = '';
  editNodeDef = '';
  editNodeParent = '';

  readonly mergeOpen = signal(false);
  mergeTargetId = '';
  readonly confirmDeleteNodeId = signal('');

  readonly rejectingKey = signal('');
  rejectReason = '';
  readonly confirmUnassignKey = signal('');

  readonly synthOpen = signal(false);
  synthStatement = '';

  readonly mutating = signal(false);
  private detailLoadSeq = 0;

  readonly formatLocatorBound = (a: Record<string, unknown>): string => this.formatLocator(a);
  readonly otherLeafNodesBound = (excludeId: string): Record<string, unknown>[] => {
    const cb = this.activeCodebook();
    return cb ? this.otherLeafNodes(cb, excludeId) : [];
  };

  private readonly studyNameBySourceId = computed(() => {
    const studyMap = new Map<string, string>();
    for (const st of this.studies()) {
      studyMap.set(String(st['id'] ?? ''), String(st['name'] ?? ''));
    }
    const out = new Map<string, string>();
    for (const s of this.sources()) {
      const sid = String(s['id'] ?? '');
      const stId = s['study_id'] ? String(s['study_id']) : '';
      const stName = String(s['study_name'] ?? s['study'] ?? '') || (stId ? studyMap.get(stId) ?? '' : '');
      if (sid && stName) out.set(sid, stName);
    }
    return out;
  });

  readonly filteredTreeNodes = computed(() => {
    const cb = this.activeCodebook();
    if (!cb) return [];
    return filterCodeTreeNodes(this.cbNodes(cb), this.codeSearch());
  });

  readonly selectedNode = computed(() => {
    const cb = this.activeCodebook();
    const id = this.selectedNodeId();
    if (!cb || !id) return null;
    return this.cbNodes(cb).find((n) => String(n['id']) === id) ?? null;
  });

  readonly selectedNodeDeleteImpact = computed(() => {
    const cb = this.activeCodebook();
    const nid = this.selectedNodeId();
    return cb && nid ? this.nodeDeleteImpact(cb, nid) : { descendantCount: 0, passageCount: 0 };
  });

  readonly selectedOtherLeafNodes = computed(() => {
    const cb = this.activeCodebook();
    const nid = this.selectedNodeId();
    return cb && nid ? this.otherLeafNodes(cb, nid) : [];
  });

  readonly selectedValidParents = computed(() => {
    const cb = this.activeCodebook();
    const nid = this.selectedNodeId();
    return cb && nid ? this.validParentsFor(cb, nid) : [];
  });

  readonly rejectedNodeIds = computed(() => {
    const cb = this.activeCodebook();
    return cb ? computeRejectedNodeIds(this.cbNodes(cb)) : new Set<string>();
  });

  private readonly nodeAssignments = computed(() => {
    const cb = this.activeCodebook();
    const node = this.selectedNode();
    if (!cb || !node) return [];
    const nid = String(node['id']);
    const filt = this.assignFilter();
    const rejIds = this.rejectedNodeIds();
    const includeRejectedSubtrees = filt === 'rejected';
    if (!includeRejectedSubtrees && rejIds.has(nid)) return [];
    const allowedCodeIds = new Set<string>([nid]);
    const nodes = this.cbNodes(cb);
    let added = true;
    while (added) {
      added = false;
      for (const n of nodes) {
        const pid = n['parent_id'] ? String(n['parent_id']) : '';
        const cid = String(n['id']);
        if (!includeRejectedSubtrees && rejIds.has(cid)) continue;
        if (pid && allowedCodeIds.has(pid) && !allowedCodeIds.has(cid)) {
          allowedCodeIds.add(cid);
          added = true;
        }
      }
    }
    const all = (cb['assignments'] as Record<string, unknown>[] | undefined) ?? [];
    return all.filter((a) => allowedCodeIds.has(String(a['code_id'])));
  });

  readonly availablePassageSources = computed(() => {
    const seen = new Map<string, string>();
    for (const a of this.nodeAssignments()) {
      const sid = String(a['source_id'] ?? '');
      if (sid && !seen.has(sid)) {
        seen.set(sid, String(a['source_title'] || a['source_slug'] || sid));
      }
    }
    return Array.from(seen.entries())
      .map(([id, label]) => ({ id, label }))
      .sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: 'base' }));
  });

  readonly availablePassageSpeakers = computed(() => {
    const set = new Set<string>();
    for (const a of this.nodeAssignments()) {
      const sp = String(a['speaker'] ?? '').trim();
      if (sp) set.add(sp);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  });

  readonly availablePassageStudies = computed(() => {
    const studyBySrc = this.studyNameBySourceId();
    const set = new Set<string>();
    for (const a of this.nodeAssignments()) {
      const st = String(a['study_name'] ?? a['study'] ?? '').trim() || studyBySrc.get(String(a['source_id'] ?? '')) || '';
      if (st) set.add(st);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  });

  readonly hasPassageFilters = computed(() =>
    Boolean(this.passageSearch().trim() || this.speakerFilter() || this.studyFilter() || this.sourceFilterId()),
  );

  readonly visibleAssignments = computed(() => {
    const filt = this.assignFilter();
    const srcFilt = this.sourceFilterId();
    const spFilt = this.speakerFilter();
    const stFilt = this.studyFilter();
    const q = this.passageSearch();
    const rejIds = this.rejectedNodeIds();
    const studyBySrc = this.studyNameBySourceId();
    const studyNameOfSource = (sid: string) => studyBySrc.get(sid) ?? '';

    const matched = this.nodeAssignments().filter((a) => {
      const st = String(a['check_state'] ?? 'unchecked');
      const own = String(a['owner'] ?? 'agent');
      const nodeRejected = rejIds.has(String(a['code_id'] ?? ''));
      const isRejected = st === 'rejected' || nodeRejected;
      const isPending = (own === 'agent' && st === 'unchecked') || st === 'expired';
      if (filt === 'active' && isRejected) return false;
      if (filt === 'pending_ai' && (isRejected || !isPending)) return false;
      if (filt === 'human' && (isRejected || own !== 'human')) return false;
      if (filt === 'rejected' && !isRejected) return false;
      return matchesPassageFilters(a, {
        search: q,
        speaker: spFilt,
        study: stFilt,
        sourceId: srcFilt,
        studyNameOfSource,
      });
    });
    return matched.sort(compareAssignmentsByLocator);
  });

  readonly pendingInVisible = computed(() => {
    const rejIds = this.rejectedNodeIds();
    return this.visibleAssignments().filter(
      (a) =>
        !rejIds.has(String(a['code_id'] ?? '')) &&
        ((String(a['owner']) === 'agent' && String(a['check_state']) === 'unchecked') ||
          String(a['check_state']) === 'expired'),
    );
  });

  readonly activeQuoteIdsInVisible = computed(() => {
    const rejIds = this.rejectedNodeIds();
    const ids = new Set<string>();
    for (const a of this.visibleAssignments()) {
      if (!rejIds.has(String(a['code_id'] ?? '')) && String(a['check_state']) !== 'rejected') {
        ids.add(String(a['quote_id']));
      }
    }
    return Array.from(ids);
  });

  constructor() {
    void this.loadAll();
    effect(() => {
      const slug = this.routeSlug();
      if (slug) {
        untracked(() => void this.loadCodebookDetail(slug));
      } else {
        const list = this.codebooks();
        if (list.length > 0 && !untracked(() => this.activeCodebook())) {
          const firstSlug = String(list[0]['slug']);
          untracked(() => {
            void this.router.navigate(['/coding', firstSlug], {
              replaceUrl: true,
              queryParamsHandling: 'preserve',
            });
            void this.loadCodebookDetail(firstSlug);
          });
        }
      }
    });
    watchEventsTables(this.events, CODING_SSE_TABLES, () => {
      void this.loadAll();
      const active = this.activeCodebook();
      if (active) void this.loadCodebookDetail(String(active['slug']));
    });
    effect(() => {
      const slug = this.routeSlug();
      const qpm = this.queryParamMap();
      if (!slug || !qpm) return;
      const v = qpm.get('view');
      if ((v === 'tree' || v === 'matrix') && untracked(() => this.viewMode()) !== v) {
        this.viewMode.set(v);
      }
      const codeParam = (qpm.get('code') ?? '').trim();
      const cb = this.activeCodebook();
      if (codeParam && cb && this.cbNodes(cb).some((n) => String(n['id']) === codeParam)) {
        if (untracked(() => this.selectedNodeId()) !== codeParam) {
          this.selectedNodeId.set(codeParam);
        }
      }
    });
  }

  private listLoadSeq = 0;

  private async loadAll(): Promise<void> {
    const seq = ++this.listLoadSeq;
    try {
      const [cbs, srcs, sts, cols] = await Promise.all([
        this.api.client.GET('/api/codebooks'),
        this.api.client.GET('/api/sources', { params: { query: { include_manuscripts: false } } }),
        this.api.client.GET('/api/studies'),
        this.api.client.GET('/api/collections'),
      ]);
      if (seq !== this.listLoadSeq) return;
      if (cbs.data) this.codebooks.set(cbs.data as Record<string, unknown>[]);
      if (srcs.data) this.sources.set(srcs.data as Record<string, unknown>[]);
      if (sts.data) this.studies.set(sts.data as Record<string, unknown>[]);
      if (cols.data) this.collections.set(cols.data as Record<string, unknown>[]);
    } catch {
      // Non-fatal; retried on next SSE refresh
    }
  }

  private isCodebookStillActive(cbId: string, startSlug = ''): boolean {
    const cur = this.activeCodebook();
    const routeSlug = this.routeSlug();
    if (!cur) {
      return Boolean(routeSlug) && (routeSlug === cbId || (Boolean(startSlug) && routeSlug === startSlug));
    }
    if (String(cur['id'] ?? '') !== cbId) return false;
    if (routeSlug && String(cur['slug'] ?? '') !== routeSlug && String(cur['id'] ?? '') !== routeSlug) {
      return false;
    }
    return true;
  }

  async loadCodebookDetail(ref: string): Promise<void> {
    const seq = ++this.detailLoadSeq;
    const cur = this.activeCodebook();
    const curMatchesRoute =
      !this.routeSlug() ||
      (cur !== null && (String(cur['slug']) === this.routeSlug() || String(cur['id']) === this.routeSlug()));
    if (cur && String(cur['slug']) !== ref && String(cur['id']) !== ref && !curMatchesRoute) {
      this.activeCodebook.set(null);
      this.selectedNodeId.set('');
      this.confirmDeleteCb.set(false);
    }
    let res: { data?: unknown; error?: unknown };
    try {
      res = await this.api.client.GET('/api/codebooks/{ref}', {
        params: { path: { ref } },
      });
    } catch (err) {
      if (seq !== this.detailLoadSeq) return;
      this.toast.show(extractError(err, 'Could not load codebook'), 'error');
      return;
    }
    if (seq !== this.detailLoadSeq) return;
    if (res.error || !res.data) {
      const routeSlug = this.routeSlug();
      if (routeSlug && routeSlug !== ref && cur && (String(cur['slug']) === routeSlug || String(cur['id']) === routeSlug)) {
        return;
      }
      this.activeCodebook.set(null);
      this.selectedNodeId.set('');
      this.toast.show(extractError(res.error, 'Could not load codebook'), 'error');
      return;
    }
    const cb = res.data as Record<string, unknown>;
    const routeSlug = this.routeSlug();
    if (routeSlug && String(cb['slug']) !== routeSlug && String(cb['id']) !== routeSlug) return;
    const prevId = this.activeCodebook()?.['id'];
    if (prevId && String(prevId) !== String(cb['id'])) {
      this.confirmDeleteCb.set(false);
    }
    this.activeCodebook.set(cb);
    const nodes = this.cbNodes(cb);
    const qCode = (this.queryParamMap()?.get('code') ?? '').trim();
    if (qCode && nodes.some((n) => String(n['id']) === qCode)) {
      this.selectedNodeId.set(qCode);
    } else if (nodes.length > 0 && !nodes.some((n) => String(n['id']) === this.selectedNodeId())) {
      this.selectedNodeId.set(String(nodes[0]['id']));
    } else if (nodes.length === 0) {
      this.selectedNodeId.set('');
    }
  }

  setViewMode(mode: CodingView): void {
    this.viewMode.set(mode);
    if (this.routeSlug()) {
      void this.router.navigate([], {
        relativeTo: this.route,
        queryParams: { view: mode },
        queryParamsHandling: 'merge',
      });
    }
  }

  selectCodebook(slug: string): void {
    this.sourceFilterId.set('');
    this.speakerFilter.set('');
    this.studyFilter.set('');
    this.passageSearch.set('');
    this.codeSearch.set('');
    this.cancelAddNode();
    this.editingNodeId.set('');
    this.editingCb.set(false);
    this.confirmDeleteCb.set(false);
    this.mergeOpen.set(false);
    this.mergeTargetId = '';
    this.confirmDeleteNodeId.set('');
    this.confirmUnassignKey.set('');
    this.rejectingKey.set('');
    this.rejectReason = '';
    this.synthOpen.set(false);
    this.synthStatement = '';
    void this.router.navigate(['/coding', slug]);
  }

  private syncCodeQueryParam(codeId: string | null, extra?: Record<string, string | null>): void {
    if (!this.routeSlug()) return;
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { code: codeId || null, ...extra },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  selectNode(id: string): void {
    this.selectedNodeId.set(id);
    this.editingNodeId.set('');
    this.cancelAddNode();
    this.mergeOpen.set(false);
    this.mergeTargetId = '';
    this.confirmDeleteNodeId.set('');
    this.confirmUnassignKey.set('');
    this.synthOpen.set(false);
    this.syncCodeQueryParam(id);
  }

  clearPassageFilters(): void {
    this.passageSearch.set('');
    this.speakerFilter.set('');
    this.studyFilter.set('');
    this.sourceFilterId.set('');
  }

  sourceLabelById(sourceId: string): string {
    const found = this.availablePassageSources().find((s) => s.id === sourceId);
    if (found) return found.label;
    const s = this.sources().find((x) => String(x['id']) === sourceId);
    return s ? String(s['title'] || s['slug'] || sourceId) : sourceId;
  }

  cbNodes(cb: Record<string, unknown>): Record<string, unknown>[] {
    return (cb['nodes'] as Record<string, unknown>[] | undefined) ?? [];
  }

  pendingCodebookCount(cb: Record<string, unknown>): number {
    return Number(cb['pending_ai_count'] || 0) + Number(cb['pending_ai_nodes'] || 0);
  }

  cbStats(cb: Record<string, unknown>): Record<string, number> {
    return (cb['stats'] as Record<string, number> | undefined) ?? {
      node_count: 0,
      leaf_count: 0,
      max_depth: 0,
      assignment_count: 0,
      pending_ai_count: 0,
      source_count: 0,
    };
  }

  nodeDeleteImpact(cb: Record<string, unknown>, nodeId: string): { descendantCount: number; passageCount: number } {
    const assignments = (cb['assignments'] as Record<string, unknown>[] | undefined) ?? [];
    return computeCodeDeleteImpact(this.cbNodes(cb), assignments, nodeId);
  }

  otherLeafNodes(cb: Record<string, unknown>, excludeId: string): Record<string, unknown>[] {
    const nodes = this.cbNodes(cb);
    const rejIds = computeRejectedNodeIds(nodes);
    return nodes.filter(
      (n) => Boolean(n['is_leaf']) && String(n['id']) !== excludeId && !rejIds.has(String(n['id'])),
    );
  }

  validParentsFor(cb: Record<string, unknown>, nodeId: string): Record<string, unknown>[] {
    const nodes = this.cbNodes(cb);
    const rejIds = computeRejectedNodeIds(nodes);
    const descendants = new Set<string>([nodeId]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const n of nodes) {
        const pid = n['parent_id'] ? String(n['parent_id']) : '';
        const cid = String(n['id']);
        if (pid && descendants.has(pid) && !descendants.has(cid)) {
          descendants.add(cid);
          changed = true;
        }
      }
    }
    const height = (id: string): number => {
      const ch = nodes.filter((n) => String(n['parent_id'] ?? '') === id);
      return ch.length === 0 ? 1 : 1 + Math.max(...ch.map((c) => height(String(c['id']))));
    };
    const subH = height(nodeId);
    return nodes.filter((n) => {
      const id = String(n['id']);
      if (descendants.has(id) || rejIds.has(id)) return false;
      if (Number(n['direct_count'] || 0) > 0) return false;
      return Number(n['depth'] || 1) + subH <= 3;
    });
  }

  async createCodebook(): Promise<void> {
    const title = this.newCbTitle.trim();
    if (!title || this.creatingCb()) return;
    await runMutation({
      busy: this.creatingCb,
      toast: this.toast,
      task: () =>
        this.api.client.POST('/api/codebooks', {
          body: { title, description: this.newCbDesc.trim() },
        }),
      okMsg: `Created codebook "${title}"`,
      errMsg: 'Could not create codebook',
      onSuccess: async (res) => {
        const created = res.data as Record<string, unknown>;
        this.newCbTitle = '';
        this.newCbDesc = '';
        this.createOpen.set(false);
        await this.loadAll();
        void this.router.navigate(['/coding', String(created['slug'])]);
      },
    });
  }

  startEditCodebook(cb: Record<string, unknown>): void {
    if (this.editingCb()) {
      this.editingCb.set(false);
      return;
    }
    this.confirmDeleteCb.set(false);
    this.editCbTitle = String(cb['title'] ?? '');
    this.editCbDesc = String(cb['description'] ?? '');
    this.editingCb.set(true);
  }

  async saveEditCodebook(cb: Record<string, unknown>): Promise<void> {
    const title = this.editCbTitle.trim();
    if (!title || this.savingCb()) return;
    const cbId = String(cb['id']);
    await runMutation({
      busy: this.savingCb,
      toast: this.toast,
      task: () =>
        this.api.client.PATCH('/api/codebooks/{ref}', {
          params: { path: { ref: cbId } },
          body: { title, description: this.editCbDesc.trim() },
        }),
      okMsg: 'Codebook updated',
      errMsg: 'Could not update codebook',
      onSuccess: async () => {
        if (this.isCodebookStillActive(cbId)) {
          this.editingCb.set(false);
          await Promise.all([this.loadCodebookDetail(cbId), this.loadAll()]);
        } else {
          await this.loadAll();
        }
      },
    });
  }

  async deleteCodebook(id: string): Promise<void> {
    if (this.mutating()) return;
    await runMutation({
      busy: this.mutating,
      toast: this.toast,
      task: () => this.api.client.DELETE('/api/codebooks/{ref}', { params: { path: { ref: id } } }),
      okMsg: 'Codebook deleted',
      okKind: 'info',
      errMsg: 'Could not delete codebook',
      onSuccess: async () => {
        ++this.detailLoadSeq;
        this.activeCodebook.set(null);
        this.editingCb.set(false);
        this.confirmDeleteCb.set(false);
        await this.loadAll();
        void this.router.navigate(['/coding']);
      },
    });
  }

  openAddNode(parentId: string | null): void {
    this.addingUnderParent.set(parentId ?? '__ROOT__');
    this.addNodeName = '';
    this.addNodeDef = '';
    this.migrateParentQuotes = false;
    this.editingNodeId.set('');
    this.cancelMerge();
  }

  cancelAddNode(): void {
    this.addingUnderParent.set(null);
    this.addNodeName = '';
    this.addNodeDef = '';
    this.migrateParentQuotes = false;
  }

  submitRootNodeFromChild(cbId: string, ev: { name: string; definition: string }): void {
    this.addNodeName = ev.name;
    this.addNodeDef = ev.definition;
    this.migrateParentQuotes = false;
    void this.submitAddNode(cbId, null);
  }

  async submitAddNode(cbId: string, parentId: string | null): Promise<void> {
    const name = this.addNodeName.trim();
    if (!name || this.mutating()) return;
    await runMutation({
      busy: this.mutating,
      toast: this.toast,
      task: () =>
        this.api.client.POST('/api/codebooks/{ref}/nodes', {
          params: { path: { ref: cbId } },
          body: {
            name,
            parent_id: parentId,
            definition: this.addNodeDef.trim(),
            migrate_parent_quotes: this.migrateParentQuotes,
          },
        }),
      okMsg: `Added code "${name}"`,
      errMsg: 'Could not add code',
      onSuccess: async (res) => {
        const created = res.data as Record<string, unknown>;
        if (this.isCodebookStillActive(cbId)) {
          this.cancelAddNode();
          await this.loadCodebookDetail(cbId);
        }
        await this.loadAll();
        if (created['id'] && this.isCodebookStillActive(cbId)) {
          const nextId = String(created['id']);
          this.selectedNodeId.set(nextId);
          this.syncCodeQueryParam(nextId);
        }
      },
    });
  }

  startEditNode(node: Record<string, unknown>): void {
    this.editingNodeId.set(String(node['id']));
    this.editNodeName = String(node['name'] ?? '');
    this.editNodeDef = String(node['definition'] ?? '');
    this.editNodeParent = node['parent_id'] ? String(node['parent_id']) : '';
    this.cancelAddNode();
    this.cancelMerge();
  }

  async saveEditNode(cbId: string, codeId: string): Promise<void> {
    const name = this.editNodeName.trim();
    if (!name || this.mutating()) return;
    const cur = this.selectedNode();
    const oldParent = cur?.['parent_id'] ? String(cur['parent_id']) : '';
    const moved = this.editNodeParent !== oldParent;
    await runMutation({
      busy: this.mutating,
      toast: this.toast,
      task: () =>
        this.api.client.PATCH('/api/codebooks/{ref}/nodes/{code_id}', {
          params: { path: { ref: cbId, code_id: codeId } },
          body: {
            name,
            definition: this.editNodeDef.trim(),
            move_parent: moved,
            parent_id: moved ? (this.editNodeParent || null) : undefined,
          },
        }),
      okMsg: 'Code updated',
      errMsg: 'Could not update code',
      onSuccess: async () => {
        if (this.isCodebookStillActive(cbId)) {
          this.editingNodeId.set('');
          await this.loadCodebookDetail(cbId);
        }
      },
    });
  }

  async checkNode(cbId: string, codeId: string, verdict: 'accept' | 'reject'): Promise<void> {
    if (this.mutating()) return;
    await runMutation({
      busy: this.mutating,
      toast: this.toast,
      task: () =>
        this.api.client.POST('/api/codebooks/{ref}/nodes/{code_id}/check', {
          params: { path: { ref: cbId, code_id: codeId } },
          body: { verdict, note: '' },
        }),
      okMsg: verdict === 'accept' ? 'Code approved (promoted to Human)' : 'Code rejected',
      errMsg: 'Could not update code check',
      onSuccess: async () => {
        if (this.isCodebookStillActive(cbId)) await this.loadCodebookDetail(cbId);
        await this.loadAll();
      },
    });
  }

  toggleMerge(): void {
    if (this.mergeOpen()) {
      this.cancelMerge();
    } else {
      this.mergeTargetId = '';
      this.mergeOpen.set(true);
    }
  }

  cancelMerge(): void {
    this.mergeOpen.set(false);
    this.mergeTargetId = '';
  }

  async submitMerge(cbId: string, sourceId: string): Promise<void> {
    if (!this.mergeTargetId || this.mutating()) return;
    const targetId = this.mergeTargetId;
    await runMutation({
      busy: this.mutating,
      toast: this.toast,
      task: () =>
        this.api.client.POST('/api/codebooks/{ref}/nodes/{code_id}/merge', {
          params: { path: { ref: cbId, code_id: targetId } },
          body: { source_ids: [sourceId] },
        }),
      okMsg: 'Merged code into target leaf',
      errMsg: 'Merge failed',
      onSuccess: async () => {
        if (this.isCodebookStillActive(cbId)) {
          this.cancelMerge();
          await this.loadCodebookDetail(cbId);
        }
        if (this.isCodebookStillActive(cbId)) {
          this.selectedNodeId.set(targetId);
          this.syncCodeQueryParam(targetId);
        }
        await this.loadAll();
      },
    });
  }

  async deleteNode(cbId: string, codeId: string): Promise<void> {
    if (this.mutating()) return;
    await runMutation({
      busy: this.mutating,
      toast: this.toast,
      task: () =>
        this.api.client.DELETE('/api/codebooks/{ref}/nodes/{code_id}', {
          params: { path: { ref: cbId, code_id: codeId } },
        }),
      okMsg: 'Code deleted',
      okKind: 'info',
      errMsg: 'Could not delete code',
      onSuccess: async () => {
        if (this.isCodebookStillActive(cbId)) {
          this.confirmDeleteNodeId.set('');
          this.selectedNodeId.set('');
          await this.loadCodebookDetail(cbId);
        }
        if (this.isCodebookStillActive(cbId)) {
          this.syncCodeQueryParam(this.selectedNodeId() || null);
        }
        await this.loadAll();
      },
    });
  }

  async checkSingleAssignment(cbId: string, codeId: string, quoteId: string, verdict: 'accept' | 'reject'): Promise<void> {
    if (this.mutating()) return;
    await runMutation({
      busy: this.mutating,
      toast: this.toast,
      task: () =>
        this.api.client.POST('/api/codebooks/{ref}/assignments/check', {
          params: { path: { ref: cbId } },
          body: { items: [{ code_id: codeId, quote_id: quoteId }], verdict, note: '' },
        }),
      okMsg: verdict === 'accept' ? 'Coding approved (promoted to Human)' : 'Coding rejected',
      errMsg: 'Action failed',
      onSuccess: async () => {
        if (this.isCodebookStillActive(cbId)) await this.loadCodebookDetail(cbId);
        await this.loadAll();
      },
    });
  }

  startRejectAssignment(key: string): void {
    this.rejectingKey.set(key);
    this.rejectReason = '';
  }

  async confirmRejectAssignment(cbId: string, codeId: string, quoteId: string): Promise<void> {
    if (this.mutating()) return;
    await runMutation({
      busy: this.mutating,
      toast: this.toast,
      task: () =>
        this.api.client.POST('/api/codebooks/{ref}/assignments/check', {
          params: { path: { ref: cbId } },
          body: { items: [{ code_id: codeId, quote_id: quoteId }], verdict: 'reject', note: this.rejectReason.trim() },
        }),
      okMsg: 'Coding rejected',
      okKind: 'info',
      errMsg: 'Could not reject coding',
      onSuccess: async () => {
        if (this.isCodebookStillActive(cbId)) {
          this.rejectingKey.set('');
          this.rejectReason = '';
          await this.loadCodebookDetail(cbId);
        }
        await this.loadAll();
      },
    });
  }

  async approveAllVisible(cbId: string): Promise<void> {
    const items = this.pendingInVisible().map((a) => ({
      code_id: String(a['code_id']),
      quote_id: String(a['quote_id']),
    }));
    if (items.length === 0 || this.mutating()) return;
    await runMutation({
      busy: this.mutating,
      toast: this.toast,
      task: () =>
        this.api.client.POST('/api/codebooks/{ref}/assignments/check', {
          params: { path: { ref: cbId } },
          body: { items, verdict: 'accept', note: '' },
        }),
      okMsg: `Approved ${items.length} AI coding(s)`,
      errMsg: 'Batch approval failed',
      onSuccess: async () => {
        if (this.isCodebookStillActive(cbId)) await this.loadCodebookDetail(cbId);
        await this.loadAll();
      },
    });
  }

  async moveAssignmentTo(cbId: string, fromCodeId: string, quoteId: string, selectEl: HTMLSelectElement): Promise<void> {
    const toCodeId = selectEl.value;
    if (!toCodeId) return;
    selectEl.value = '';
    if (this.mutating()) return;
    await runMutation({
      busy: this.mutating,
      toast: this.toast,
      task: () =>
        this.api.client.POST('/api/codebooks/{ref}/assignments/move', {
          params: { path: { ref: cbId } },
          body: { from_code_id: fromCodeId, quote_id: quoteId, to_code_id: toCodeId },
        }),
      okMsg: 'Moved passage to leaf code',
      errMsg: 'Move failed',
      onSuccess: async () => {
        if (this.isCodebookStillActive(cbId)) await this.loadCodebookDetail(cbId);
      },
    });
  }

  async unassign(cbId: string, codeId: string, quoteId: string): Promise<void> {
    if (this.mutating()) return;
    await runMutation({
      busy: this.mutating,
      toast: this.toast,
      task: async () => {
        const res = await this.api.client.DELETE('/api/codebooks/{ref}/assignments', {
          params: { path: { ref: cbId }, query: { code_id: codeId, quote_id: quoteId } },
        });
        if (this.isCodebookStillActive(cbId)) this.confirmUnassignKey.set('');
        return res;
      },
      okMsg: 'Passage unassigned',
      okKind: 'info',
      errMsg: 'Could not unassign passage',
      onSuccess: async () => {
        if (this.isCodebookStillActive(cbId)) await this.loadCodebookDetail(cbId);
        await this.loadAll();
      },
    });
  }

  async createFindingFromCode(node: Record<string, unknown>): Promise<void> {
    const stmt = this.synthStatement.trim();
    const qids = this.activeQuoteIdsInVisible();
    if (!stmt || qids.length === 0 || this.mutating()) return;
    await runMutation({
      busy: this.mutating,
      toast: this.toast,
      task: () =>
        this.api.client.POST('/api/knowledge/items', {
          body: {
            kind: 'synthesized',
            statement: stmt,
            design: 'qualitative coding',
            scope_text: String(node['path'] ?? ''),
            quote_ids: qids,
          },
        }),
      okMsg: `Created finding grounded in ${qids.length} coded quote(s)`,
      errMsg: 'Could not create finding',
      onSuccess: () => {
        this.synthStatement = '';
        this.synthOpen.set(false);
      },
    });
  }

  async runAiCoding(cb: Record<string, unknown>): Promise<void> {
    if (this.runningAi()) return;
    const quoteScope = (val: string) => (/[\s"'\\]/.test(val) ? JSON.stringify(val) : val);
    const mode = this.aiMode();
    const parts = [String(cb['slug']), `--mode ${mode}`];
    const tgt = this.aiTarget();
    if (tgt.startsWith('src:')) parts.push(`--source ${tgt.slice(4)}`);
    else if (tgt.startsWith('study:')) parts.push(`--in ${quoteScope('study:' + tgt.slice(6))}`);
    else if (tgt.startsWith('col:')) parts.push(`--in ${quoteScope('collection:' + tgt.slice(4))}`);
    const chosenModel = this.aiModel().trim();
    await runMutation({
      busy: this.runningAi,
      toast: this.toast,
      task: () =>
        this.api.client.POST('/api/jobs', {
          body: { cmd: 'code', text: parts.join(' '), model: chosenModel || null },
        }),
      okMsg: `Started /code (${mode}) on ${String(cb['slug'])}${chosenModel ? ` (${chosenModel})` : ''}`,
      errMsg: 'Could not start /code',
    });
  }

  matrixSources(cb: Record<string, unknown>): Record<string, unknown>[] {
    const m = cb['matrix'] as Record<string, unknown> | undefined;
    return (m?.['sources'] as Record<string, unknown>[] | undefined) ?? [];
  }

  matrixRows(cb: Record<string, unknown>): Record<string, unknown>[] {
    const m = cb['matrix'] as Record<string, unknown> | undefined;
    return (m?.['rows'] as Record<string, unknown>[] | undefined) ?? [];
  }

  matrixCellCount(row: Record<string, unknown>, sourceId: string): number {
    const counts = row['counts'] as Record<string, number> | undefined;
    return Number(counts?.[sourceId] ?? 0);
  }

  exportMatrixCsv(cb: Record<string, unknown>): void {
    const csv = buildCodingMatrixCsv(this.matrixSources(cb), this.matrixRows(cb));
    downloadTextFile(`${String(cb['slug'] || 'codebook')}-matrix.csv`, csv, 'text/csv;charset=utf-8');
    this.toast.show('Coding matrix exported as CSV', 'success');
  }

  jumpFromMatrix(codeId: string, sourceId: string): void {
    this.selectedNodeId.set(codeId);
    this.sourceFilterId.set(sourceId);
    this.viewMode.set('tree');
    this.syncCodeQueryParam(codeId, { view: 'tree' });
  }

  openSourceInReader(slug: string): void {
    void this.router.navigate(['/sources', slug]);
  }

  openPassageInReader(a: Record<string, unknown>): void {
    const slug = String(a['source_slug'] ?? '');
    if (!slug) return;
    void this.router.navigate(['/sources', slug], { queryParams: buildPassageReaderParams(a) });
  }

  formatLocator(a: Record<string, unknown>): string {
    if (Array.isArray(a['lines']) && a['lines'].length > 0) {
      const ls = a['lines'] as number[];
      return ls.length > 1 && ls[0] !== ls[ls.length - 1] ? `l. ${ls[0]}–${ls[ls.length - 1]}` : `l. ${ls[0]}`;
    }
    const ltype = String(a['locator_type'] ?? 'page');
    if (a['page'] && ltype === 'page') {
      const src = this.sources().find((s) => String(s['id'] ?? '') === String(a['source_id'] ?? ''));
      return formatPageRef(src, Number(a['page']));
    }
    if (a['locator']) return String(a['locator']);
    if (a['page']) {
      const src = this.sources().find((s) => String(s['id'] ?? '') === String(a['source_id'] ?? ''));
      return formatPageRef(src, Number(a['page']));
    }
    return '';
  }
}

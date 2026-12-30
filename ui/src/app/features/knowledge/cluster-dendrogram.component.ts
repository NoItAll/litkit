import { Component, DestroyRef, ElementRef, HostListener, afterRenderEffect, computed, effect, inject, input, output, signal, untracked, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ApiService } from '../../core/api.service';
import { ToastService } from '../../core/toast.service';
import {
  extractError,
  scrollIntoViewRespectingMotion,
  shortModelName,
  slugify,
  truncateText,
} from '../../core/ui-utils';
import { WorkspaceStateService } from '../../core/workspace-state.service';
import { ExportMenuComponent } from '../../shared/export-menu.component';
import { ModelPickerComponent } from '../../shared/model-picker.component';
import {
  type ClusterDetail,
  type DendrogramNode,
  type DendrogramSuggestion,
  type DendrogramTree,
  type FixedPopoverPos,
  type ItemTypeOption,
  type SeedItem,
  buildSeedScope,
  computeFixedPopoverPos,
  computeNodeDescendantIds,
  formatClusterListCounts,
  itemTypeLabel,
  mapRawSeedItems,
  normalizeClusterDetail,
} from './cluster-dendrogram-helpers';
import { ClusterSuggestionsPanelComponent } from './cluster-suggestions-panel.component';
import { ClusterTreeComponent } from './cluster-tree.component';
import { ClusterUngroupedTrayComponent } from './cluster-ungrouped-tray.component';
import { ClusterWizardComponent } from './cluster-wizard.component';

export {
  type ClusterDetail,
  type DendrogramNode,
  type DendrogramSuggestion,
  type DendrogramTree,
  type ItemTypeOption,
  type SeedItem,
  buildSeedScope,
  computeNodeDescendantIds,
  itemTypeLabel,
  normalizeClusterDetail,
};

@Component({
  selector: 'lk-cluster-dendrogram',
  standalone: true,
  imports: [
    FormsModule,
    ExportMenuComponent,
    ModelPickerComponent,
    ClusterWizardComponent,
    ClusterSuggestionsPanelComponent,
    ClusterTreeComponent,
    ClusterUngroupedTrayComponent,
  ],
  template: `
    <div class="dendro-layout">
      <aside class="dendro-sidebar">
        <button
          type="button"
          class="primary sm new-btn"
          (click)="startCreating()"
        >
          + New Dendrogram
        </button>

        @if (clusters().length === 0) {
          <div class="empty side-empty">No saved dendrograms yet.</div>
        } @else {
          <div class="list-stack">
            @for (c of clusters(); track String(c['id'] || c['slug'])) {
              @let ref = String(c['slug'] || c['id']);
              <button
                type="button"
                class="list-item"
                [class.active]="!creating() && activeCluster()?.slug === ref"
                (click)="openCluster(ref)"
              >
                <span class="item-title">{{ c['title'] || c['slug'] }}</span>
                <div class="row side-meta">
                  <span class="chip tiny-chip">{{ itemTypeLabel(String(c['item_type'] || c['kind'] || '')) }}</span>
                  <span class="muted mono sub-meta">{{ listClusterCounts(c) }}</span>
                </div>
              </button>
            }
          </div>
        }
      </aside>

      <section class="dendro-main">
        @if (error()) {
          <div class="alert row between mb-sm" role="alert">
            <span>{{ error() }}</span>
            <button type="button" class="ghost sm" aria-label="Dismiss error" (click)="error.set('')">✕</button>
          </div>
        }

        @if (creating() || (clusters().length === 0 && !activeCluster())) {
          <lk-cluster-wizard
            #wizardView
            [canCancel]="clusters().length > 0 && !!activeCluster()"
            [itemTypeOptions]="itemTypeOptions()"
            [newItemType]="newItemType()"
            [hasWizardScope]="hasWizardScope()"
            [reviews]="reviews()"
            [collections]="collections()"
            [totalSourcesCount]="sources().length"
            [filteredSources]="filteredWizardSources()"
            [selectedReviewIds]="selectedReviewIds()"
            [selectedCollectionNames]="selectedCollectionNames()"
            [selectedSourceIds]="selectedSourceIds()"
            [sourcePickerOpen]="sourcePickerOpen()"
            [sourceSearch]="sourceSearch()"
            [previewLoading]="previewLoading()"
            [previewExpanded]="previewExpanded()"
            [previewItems]="previewItems()"
            [excludedPreviewIds]="excludedPreviewIds()"
            [activeSeedCount]="activeSeedCount()"
            [scopeSummary]="wizardScopeSummary()"
            [newTitle]="newTitle()"
            [titleCollision]="wizardTitleCollision()"
            [canCreateCluster]="canCreateCluster()"
            [initialGroupsPopOpen]="initialGroupsPopOpen()"
            [initialGroupsPopPos]="initialGroupsPopPos()"
            [initialGroupPrompt]="initialGroupPrompt"
            [llmModel]="llmModel()"
            [llmModelPlaceholder]="llmModelPlaceholder()"
            [online]="ws.online()"
            (cancelWizard)="creating.set(false)"
            (selectItemType)="selectNewItemType($event)"
            (clearScope)="clearWizardScope()"
            (toggleReview)="toggleReviewScope($event)"
            (toggleCollection)="toggleCollectionScope($event)"
            (toggleSourcePicker)="sourcePickerOpen.set(!sourcePickerOpen())"
            (sourceSearchChange)="sourceSearch.set($event)"
            (toggleSource)="toggleSourceScope($event)"
            (togglePreviewExpanded)="previewExpanded.set(!previewExpanded())"
            (togglePreviewSeed)="togglePreviewSeed($event)"
            (titleInput)="onWizardTitleInput($event)"
            (createBlank)="createCluster('blank')"
            (toggleInitialGroupsPopover)="toggleInitialGroupsPopover($event)"
            (closeInitialGroupsPopover)="initialGroupsPopOpen.set(false)"
            (initialGroupPromptChange)="initialGroupPrompt = $event"
            (llmModelChange)="llmModel.set($event)"
            (createWithInitialGroups)="createWithInitialGroups()"
          />
        } @else if (activeCluster(); as cl) {
          <section class="card header-card">
            <div class="row between header-top">
              <div class="row header-title-wrap">
                <h2 class="mb-0">{{ cl.title }}</h2>
                <span class="chip">{{ itemTypeLabel(cl.item_type) }}</span>
                <span class="muted mono tiny-hint">
                  {{ cl.tree.seed_ids.length }} seeds · {{ groupedItemCount() }} grouped · {{ cl.ungrouped_ids.length }} ungrouped · {{ maxLevel() }} level{{ maxLevel() === 1 ? '' : 's' }}
                </span>
              </div>
              <div class="row nowrap header-btns">
                <button type="button" class="ghost sm" [disabled]="mutating()" (click)="syncSeeds()" title="Pull in any new matching seeds from this dendrogram's scope">
                  Sync seeds
                </button>
                <button type="button" class="ghost sm" (click)="startRenameCluster(cl)">Rename</button>
                <lk-export-menu kind="cluster" [entityId]="cl.id" [compact]="true" />
                <button type="button" class="ghost sm danger-text" (click)="clusterAction.set('delete')">Delete…</button>
              </div>
            </div>

            @if (clusterAction() === 'rename') {
              <form class="row mt-xs" (ngSubmit)="confirmRenameCluster(cl)" (keydown.escape)="clusterAction.set('')">
                <input
                  #clusterRenameInput
                  type="text"
                  class="grow"
                  [(ngModel)]="clusterRenameDraft"
                  name="dCrename"
                  aria-label="New dendrogram title"
                  required
                />
                <button type="button" class="ghost sm" (click)="clusterAction.set('')">Cancel</button>
                <button type="submit" class="primary sm" [disabled]="mutating() || !clusterRenameDraft.trim()">Save</button>
              </form>
            } @else if (clusterAction() === 'delete') {
              <div class="inline-panel row between mt-xs">
                <span>Delete dendrogram “{{ cl.title }}”? This cannot be undone.</span>
                <span class="row">
                  <button type="button" class="ghost sm" (click)="clusterAction.set('')">Cancel</button>
                  <button type="button" class="danger sm" [disabled]="mutating()" (click)="confirmDeleteCluster(cl)">Delete</button>
                </span>
              </div>
            }

            <div class="toolbar">
              <div class="row toolbar-manual">
                @if (selectedNodeIds().size === 0 && selectedItemIds().size >= 1) {
                  <button
                    type="button"
                    class="primary sm"
                    [disabled]="mutating()"
                    (click)="openManualGroupForm('group')"
                  >
                    Group selected ({{ selectedItemIds().size }})
                  </button>
                }
                @if (canMergeSelected()) {
                  <button
                    type="button"
                    class="primary sm"
                    [disabled]="mutating() || hasAncestorDescendantSelection()"
                    [title]="hasAncestorDescendantSelection() ? 'Cannot merge a node with its own ancestor or descendant — deselect one of them first.' : ''"
                    (click)="openManualGroupForm('merge')"
                  >
                    Merge into next level ({{ selectedNodeIds().size + selectedItemIds().size }})
                  </button>
                }
                @if (selectedNodeIds().size > 0 || selectedItemIds().size > 0) {
                  <button type="button" class="ghost sm" (click)="clearSelection()">Clear selection</button>
                }
                @if (selectedNodeIds().size === 0 && selectedItemIds().size === 0) {
                  <span class="muted tiny-hint">Check items or nodes below to group / merge manually, or use LLM suggestions.</span>
                }
              </div>

              <div class="row toolbar-llm">
                <div class="pop-anchor">
                  <button
                    #mergePopBtn
                    type="button"
                    class="sm"
                    [class.active-btn]="mergePopOpen()"
                    [attr.aria-expanded]="mergePopOpen()"
                    aria-haspopup="dialog"
                    [disabled]="suggestLoading() || mutating() || hasAncestorDescendantSelection() || (rootNodes().length === 0 && cl.ungrouped_ids.length === 0)"
                    [title]="hasAncestorDescendantSelection() ? 'Cannot merge a node with its own ancestor or descendant — deselect one of them first.' : ''"
                    (click)="toggleMergePopover($event)"
                  >
                    {{ suggestLoading() && suggestMode() === 'merge' ? 'Thinking…' : 'Suggest next merge line…' }}
                  </button>
                  @if (mergePopOpen()) {
                    <div
                      class="popover-box fixed-popover dendro-pop"
                      role="dialog"
                      aria-label="Suggest next merge line"
                      [style.top.px]="mergePopPos()?.top"
                      [style.bottom.px]="mergePopPos()?.bottom"
                      [style.left.px]="mergePopPos()?.left ?? 16"
                      [style.width.px]="mergePopPos()?.width ?? 360"
                      (click)="$event.stopPropagation()"
                    >
                      <div class="stack-xs">
                        <label class="label" for="dMergePrompt">Optional grouping guidance</label>
                        <textarea
                          #mergePromptInput
                          id="dMergePrompt"
                          class="pop-textarea"
                          rows="3"
                          [(ngModel)]="mergePrompt"
                          name="dMergePrompt"
                          placeholder="Optional grouping guidance (e.g. merge by shared mechanism or research theme)…"
                        ></textarea>
                      </div>
                      <div class="pop-model-row">
                        <span class="label">Model</span>
                        <lk-model-picker
                          [model]="llmModel()"
                          (modelChange)="llmModel.set($event)"
                          [placeholder]="llmModelPlaceholder()"
                          ariaLabel="Grouping model"
                        />
                        @if (!ws.online()) {
                          <span class="muted tiny-hint">OpenCode is offline — will use offline TF-IDF fallback.</span>
                        }
                      </div>
                      <div class="row between">
                        <button type="button" class="ghost sm" (click)="mergePopOpen.set(false)">Cancel</button>
                        <button
                          type="button"
                          class="primary sm"
                          [disabled]="suggestLoading() || mutating() || hasAncestorDescendantSelection()"
                          (click)="confirmSuggestMerge()"
                        >
                          Suggest
                        </button>
                      </div>
                    </div>
                  }
                </div>
              </div>
            </div>

            @if (manualFormMode()) {
              <form class="inline-panel stack-xs mt-xs" (ngSubmit)="submitManualGroup()" (keydown.escape)="manualFormMode.set('')">
                <strong>{{ manualFormMode() === 'merge' ? 'Merge selected into a higher-level theme' : 'Create new Level 1 group' }}</strong>
                <input
                  #manualLabelInput
                  type="text"
                  [(ngModel)]="manualNodeLabel"
                  name="dManualLabel"
                  placeholder="Group / theme name…"
                  aria-label="Group or theme name"
                  required
                />
                <textarea
                  rows="2"
                  class="full-textarea"
                  [(ngModel)]="manualNodeDesc"
                  name="dManualDesc"
                  placeholder="Short description (optional)…"
                  aria-label="Short description"
                ></textarea>
                <div class="row end">
                  <button type="button" class="ghost sm" (click)="manualFormMode.set('')">Cancel</button>
                  <button type="submit" class="primary sm" [disabled]="!manualNodeLabel.trim() || mutating()">
                    {{ manualFormMode() === 'merge' ? 'Merge' : 'Create group' }}
                  </button>
                </div>
              </form>
            }
          </section>

          @if (suggestLoading() || suggestions().length > 0 || suggestionNote()) {
            <lk-cluster-suggestions-panel
              [suggestMode]="suggestMode()"
              [suggestLoading]="suggestLoading()"
              [suggestLoadingLabel]="suggestLoadingLabel()"
              [suggestionModel]="suggestionModel()"
              [suggestionNote]="suggestionNote()"
              [suggestions]="suggestions()"
              [selectedCount]="selectedSuggestionCount()"
              [altPrompt]="altPrompt"
              [mutating]="mutating()"
              [nodeLabelFn]="nodeLabelBound"
              [seedTextFn]="seedTextBound"
              (dismiss)="dismissSuggestions()"
              (toggleSuggestion)="toggleSuggestion($event)"
              (updateField)="updateSuggestionField($event.index, $event.field, $event.value)"
              (altPromptChange)="altPrompt = $event"
              (requestAlternative)="requestAlternativeGrouping()"
              (applySelected)="applySelectedSuggestions()"
            />
          }

          <lk-cluster-tree
            #treeView
            [rootNodes]="rootNodes()"
            [maxLevel]="maxLevel()"
            [levelHeaders]="levelHeaders()"
            [selectedNodeIds]="selectedNodeIds()"
            [renamingNodeId]="renamingNodeId()"
            [renameNodeLabel]="renameNodeLabel"
            [renameNodeDesc]="renameNodeDesc"
            [mutating]="mutating()"
            [childNodesFn]="childNodesBound"
            [totalLeafCountFn]="totalLeafCountBound"
            [reparentTargetsFn]="reparentTargetsBound"
            [otherNodesForMoveFn]="otherNodesForMoveBound"
            [seedItemFn]="seedItemBound"
            (toggleNodeSelect)="toggleNodeSelect($event)"
            (startRenameNode)="startRenameNode($event)"
            (cancelRenameNode)="renamingNodeId.set('')"
            (confirmRenameNode)="confirmRenameNode($event)"
            (renameNodeLabelChange)="renameNodeLabel = $event"
            (renameNodeDescChange)="renameNodeDesc = $event"
            (approveNode)="approveNode($event)"
            (dissolveNode)="dissolveNode($event)"
            (reparentNode)="reparentNode($event.nodeId, $event.parentId)"
            (openSeedCite)="openSeedCite($event)"
            (moveItemSelect)="onMoveItemSelect($event.itemId, $event.targetNodeId, $event.selectEl)"
            (ungroupItem)="moveItem($event, '')"
            (dropItem)="dropItem($event)"
          />

          <lk-cluster-ungrouped-tray
            [ungroupedIds]="cl.ungrouped_ids"
            [droppedIds]="cl.dropped"
            [treeNodes]="cl.tree.nodes"
            [selectedItemIds]="selectedItemIds()"
            [allSelected]="allUngroupedSelected()"
            [ungroupPrompt]="ungroupPrompt"
            [llmModel]="llmModel()"
            [llmModelPlaceholder]="llmModelPlaceholder()"
            [suggestLoading]="suggestLoading()"
            [suggestMode]="suggestMode()"
            [hasPreviousGroupings]="previousGroupings().length > 0"
            [mutating]="mutating()"
            [seedItemFn]="seedItemBound"
            (toggleSelectAll)="toggleSelectAllUngrouped()"
            (openManualGroup)="openManualGroupForm('group')"
            (ungroupPromptChange)="ungroupPrompt = $event"
            (llmModelChange)="llmModel.set($event)"
            (suggestGrouping)="suggestUngrouped($event)"
            (toggleItemSelect)="toggleItemSelect($event)"
            (openSeedCite)="openSeedCite($event)"
            (addToGroupSelect)="onAddToGroupSelect($event.itemId, $event.targetNodeId, $event.selectEl)"
            (dropItem)="dropItem($event)"
            (restoreItem)="restoreItem($event)"
          />
        } @else {
          <div class="empty">Select a dendrogram on the left, or click <strong>+ New Dendrogram</strong> to start one.</div>
        }
      </section>
    </div>
  `,
  styles: [`
    .dendro-layout {
      display: grid;
      grid-template-columns: 240px minmax(0, 1fr);
      gap: 0.95rem;
      align-items: start;
    }
    @media (max-width: 820px) {
      .dendro-layout { grid-template-columns: 1fr; }
    }
    .dendro-sidebar { display: flex; flex-direction: column; gap: 0.55rem; }
    .dendro-main { display: flex; flex-direction: column; gap: 0.75rem; min-width: 0; }
    .new-btn { width: 100%; justify-content: center; }
    .side-empty { padding: 1.1rem 0.75rem; font-size: 0.84rem; }
    .list-stack { display: flex; flex-direction: column; gap: 0.35rem; }
    .list-item {
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: 0.2rem;
      width: 100%;
      padding: 0.5rem 0.65rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface);
      text-align: left;
      white-space: normal;
    }
    .list-item:hover { background: var(--hover); }
    .list-item.active { border-color: var(--accent); background: var(--accent-soft); }
    .item-title { font-weight: 550; color: var(--text); font-size: 0.88rem; }
    .side-meta { gap: 0.35rem; flex-wrap: wrap; }
    .tiny-chip { font-size: 0.72rem; padding: 0.05rem 0.4rem; }
    .tiny-hint { font-size: 0.78rem; }

    .pop-anchor { position: relative; }
    .popover-box {
      position: fixed;
      z-index: 80;
      min-width: 240px;
      max-width: calc(100vw - 24px);
      max-height: calc(100vh - 24px);
      overflow-y: auto;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      box-shadow: var(--shadow-md);
      padding: 0.65rem 0.75rem;
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
    }
    .dendro-pop { width: min(360px, calc(100vw - 24px)); }
    .pop-model-row {
      display: flex;
      flex-direction: column;
      gap: 0.25rem;
      padding-top: 0.35rem;
      border-top: 1px solid var(--border);
    }
    .pop-model-row lk-model-picker { width: 100%; --model-picker-max-width: 100%; }
    .pop-textarea, .full-textarea {
      width: 100%;
      resize: vertical;
      line-height: 1.4;
      font-size: 0.84rem;
      min-height: 52px;
    }

    .header-card { margin-bottom: 0; padding: 0.8rem 0.95rem; overflow: visible; }
    .header-top { gap: 0.5rem; flex-wrap: wrap; }
    .header-title-wrap { gap: 0.45rem; flex-wrap: wrap; align-items: center; }
    .header-btns { gap: 0.3rem; }
    .toolbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;
      flex-wrap: wrap;
      margin-top: 0.6rem;
      padding-top: 0.55rem;
      border-top: 1px solid var(--border);
    }
    .toolbar-manual, .toolbar-llm { gap: 0.4rem; flex-wrap: wrap; align-items: center; }
    .inline-panel {
      padding: 0.6rem 0.75rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--bg);
    }
  `],
})
export class ClusterDendrogramComponent {
  private readonly api = inject(ApiService);
  private readonly toast = inject(ToastService);
  readonly ws = inject(WorkspaceStateService);
  readonly String = String;
  readonly slugify = (text: string) => slugify(text, 48);
  readonly truncate = truncateText;

  readonly sources = input<Record<string, unknown>[]>([]);
  readonly collections = input<Record<string, unknown>[]>([]);
  readonly reviews = input<Record<string, unknown>[]>([]);
  readonly clusters = input<Record<string, unknown>[]>([]);

  readonly changed = output<void>();
  readonly openCite = output<string>();

  readonly error = signal('');
  readonly mutating = signal(false);
  readonly creating = signal(false);
  readonly activeCluster = signal<ClusterDetail | null>(null);
  readonly clusterAction = signal<'' | 'rename' | 'delete'>('');
  clusterRenameDraft = '';

  // Creation wizard state
  readonly newItemType = signal<string>('finding');
  readonly selectedReviewIds = signal<Set<string>>(new Set());
  readonly selectedCollectionNames = signal<Set<string>>(new Set());
  readonly selectedSourceIds = signal<Set<string>>(new Set());
  readonly sourcePickerOpen = signal(false);
  readonly sourceSearch = signal('');
  readonly previewItems = signal<SeedItem[]>([]);
  readonly previewLoading = signal(false);
  readonly previewExpanded = signal(false);
  readonly excludedPreviewIds = signal<Set<string>>(new Set());
  readonly newTitle = signal('Findings — Whole library');
  readonly titleTouched = signal(false);

  // Selection & manual node creation state
  readonly selectedNodeIds = signal<Set<string>>(new Set());
  readonly selectedItemIds = signal<Set<string>>(new Set());
  readonly manualFormMode = signal<'' | 'group' | 'merge'>('');
  manualNodeLabel = '';
  manualNodeDesc = '';
  readonly renamingNodeId = signal('');
  renameNodeLabel = '';
  renameNodeDesc = '';

  // LLM suggestion & popover state
  readonly llmModel = signal('');
  readonly initialGroupsPopOpen = signal(false);
  readonly initialGroupsPopPos = signal<FixedPopoverPos | null>(null);
  initialGroupPrompt = '';
  readonly mergePopOpen = signal(false);
  readonly mergePopPos = signal<FixedPopoverPos | null>(null);
  mergePrompt = '';
  ungroupPrompt = '';
  altPrompt = '';
  readonly suggestLoading = signal(false);
  readonly suggestLoadingLabel = signal('');
  readonly suggestMode = signal<'merge' | 'group'>('merge');
  readonly suggestions = signal<DendrogramSuggestion[]>([]);
  readonly suggestionModel = signal('');
  readonly suggestionNote = signal('');
  readonly previousGroupings = signal<Array<{ label: string; description: string; item_ids: string[]; child_node_ids: string[] }>>([]);

  readonly wizardView = viewChild<ClusterWizardComponent>('wizardView');
  readonly treeView = viewChild<ClusterTreeComponent>('treeView');
  readonly manualLabelInput = viewChild<ElementRef<HTMLInputElement>>('manualLabelInput');
  readonly clusterRenameInput = viewChild<ElementRef<HTMLInputElement>>('clusterRenameInput');
  readonly mergePopBtn = viewChild<ElementRef<HTMLButtonElement>>('mergePopBtn');
  readonly mergePromptInput = viewChild<ElementRef<HTMLTextAreaElement>>('mergePromptInput');

  private readonly manualFocusTick = signal(0);
  private readonly clusterRenameFocusTick = signal(0);
  private readonly nodeRenameFocusTick = signal(0);
  private readonly initialGroupsFocusTick = signal(0);
  private readonly mergePopFocusTick = signal(0);

  private previewSeq = 0;
  private clusterLoadSeq = 0;
  private suggestSeq = 0;
  private lastActiveClusterId = '';
  private lastActiveUpdatedAt = '';

  readonly nodeLabelBound = (id: string): string => this.nodeLabel(id);
  readonly seedTextBound = (id: string): string => this.seedText(id);
  readonly childNodesBound = (parentId: string): DendrogramNode[] => this.childNodes(parentId);
  readonly totalLeafCountBound = (nodeId: string): number => this.totalLeafCount(nodeId);
  readonly reparentTargetsBound = (nodeId: string): DendrogramNode[] => this.reparentTargets(nodeId);
  readonly otherNodesForMoveBound = (nodeId: string): DendrogramNode[] => this.otherNodesForMove(nodeId);
  readonly seedItemBound = (itemId: string): SeedItem | undefined => this.seedItem(itemId);

  @HostListener('document:click')
  onDocumentClick(): void {
    this.initialGroupsPopOpen.set(false);
    this.mergePopOpen.set(false);
  }

  @HostListener('document:keydown.escape')
  onEscapeKey(): void {
    const restoreInitial = this.initialGroupsPopOpen();
    const restoreMerge = this.mergePopOpen();
    this.initialGroupsPopOpen.set(false);
    this.mergePopOpen.set(false);
    if (restoreInitial) {
      this.wizardView()?.initialGroupsBtn()?.nativeElement.focus?.();
    } else if (restoreMerge) {
      this.mergePopBtn()?.nativeElement.focus?.();
    }
  }

  @HostListener('window:resize')
  onWindowResize(): void {
    if (this.initialGroupsPopOpen()) this.initialGroupsPopOpen.set(false);
    if (this.mergePopOpen()) this.mergePopOpen.set(false);
  }

  private readonly _scrollCleanup = (() => {
    const destroyRef = inject(DestroyRef);
    const onScroll = (ev: Event) => {
      if (!this.initialGroupsPopOpen() && !this.mergePopOpen()) return;
      const target = ev.target;
      if (target instanceof HTMLElement && target.closest('.fixed-popover')) return;
      this.initialGroupsPopOpen.set(false);
      this.mergePopOpen.set(false);
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('scroll', onScroll, { capture: true, passive: true });
      destroyRef.onDestroy(() => document.removeEventListener('scroll', onScroll, { capture: true }));
    }
    return true;
  })();

  toggleInitialGroupsPopover(ev?: Event): void {
    ev?.stopPropagation();
    this.mergePopOpen.set(false);
    const opening = !this.initialGroupsPopOpen();
    if (opening) {
      const btn = (ev?.currentTarget as HTMLElement | null) ?? this.wizardView()?.initialGroupsBtn()?.nativeElement ?? null;
      this.initialGroupsPopPos.set(computeFixedPopoverPos(btn, 'left'));
      this.initialGroupsPopOpen.set(true);
      this.initialGroupsFocusTick.update((n) => n + 1);
    } else {
      this.initialGroupsPopOpen.set(false);
    }
  }

  toggleMergePopover(ev?: Event): void {
    ev?.stopPropagation();
    this.initialGroupsPopOpen.set(false);
    const opening = !this.mergePopOpen();
    if (opening) {
      const btn = (ev?.currentTarget as HTMLElement | null) ?? this.mergePopBtn()?.nativeElement ?? null;
      this.mergePopPos.set(computeFixedPopoverPos(btn, 'right'));
      this.mergePopOpen.set(true);
      this.mergePopFocusTick.update((n) => n + 1);
    } else {
      this.mergePopOpen.set(false);
    }
  }

  readonly llmModelPlaceholder = computed(() => {
    const primary = this.ws.defaultModel();
    if (primary) return `Primary (${shortModelName(primary)})`;
    return 'Primary (OpenCode default)';
  });

  readonly itemTypeOptions = computed<ItemTypeOption[]>(() => {
    const opts: ItemTypeOption[] = [
      { value: 'finding', label: 'Findings', group: 'claims' },
      { value: 'cited', label: 'Cited claims', group: 'claims' },
      { value: 'synthesized', label: 'Syntheses', group: 'claims' },
      { value: 'question', label: 'Research Questions', group: 'claims' },
    ];
    for (const ct of this.ws.customClaimTypes()) {
      opts.push({ value: `custom:${ct.slug}`, label: ct.label, group: 'claims' });
    }
    const activeType = this.activeCluster()?.item_type ?? '';
    const clusterTypes = new Set(this.clusters().map((c) => String(c['item_type'] ?? '')));
    if (activeType === 'model:explanation' || clusterTypes.has('model:explanation')) {
      opts.push({ value: 'model:explanation', label: 'Explanations', group: 'claims' });
    }
    if (activeType === 'model:process' || clusterTypes.has('model:process')) {
      opts.push({ value: 'model:process', label: 'Processes', group: 'claims' });
    }
    opts.push({ value: 'future_work_questions', label: 'Future Work & Open Questions', group: 'other' });
    return opts;
  });

  readonly filteredWizardSources = computed(() => {
    const q = this.sourceSearch().trim().toLowerCase();
    const all = this.sources();
    if (!q) return all;
    return all.filter((s) =>
      `${s['title'] ?? ''} ${s['slug'] ?? ''} ${s['year'] ?? ''}`.toLowerCase().includes(q),
    );
  });

  readonly hasWizardScope = computed(
    () =>
      this.selectedReviewIds().size > 0 ||
      this.selectedCollectionNames().size > 0 ||
      this.selectedSourceIds().size > 0,
  );

  readonly wizardScopeSummary = computed(() => {
    const parts: string[] = [];
    const rCount = this.selectedReviewIds().size;
    const cCount = this.selectedCollectionNames().size;
    const sCount = this.selectedSourceIds().size;
    if (rCount > 0) {
      if (rCount === 1) {
        const rid = Array.from(this.selectedReviewIds())[0];
        const hit = this.reviews().find((r) => String(r['id'] || r['slug']) === rid);
        parts.push(String(hit?.['title'] || hit?.['slug'] || '1 review'));
      } else {
        parts.push(`${rCount} reviews`);
      }
    }
    if (cCount > 0) {
      parts.push(cCount === 1 ? Array.from(this.selectedCollectionNames())[0] : `${cCount} collections`);
    }
    if (sCount > 0) {
      parts.push(`${sCount} paper${sCount === 1 ? '' : 's'}`);
    }
    return parts.length > 0 ? parts.join(' + ') : 'Whole library';
  });

  readonly activeSeedIds = computed(() => {
    const excluded = this.excludedPreviewIds();
    return this.previewItems()
      .map((i) => i.id)
      .filter((id) => !excluded.has(id));
  });

  readonly activeSeedCount = computed(() => this.activeSeedIds().length);

  readonly wizardTitleCollision = computed(() => {
    const title = this.newTitle().trim();
    if (!title) return false;
    const slug = this.slugify(title) || 'cluster';
    return this.clusters().some((c) => String(c['slug'] ?? '').toLowerCase() === slug.toLowerCase());
  });

  readonly canCreateCluster = computed(
    () => Boolean(this.newTitle().trim()) && !this.wizardTitleCollision() && !this.mutating(),
  );

  readonly nodesById = computed(() => {
    const map = new Map<string, DendrogramNode>();
    for (const n of this.activeCluster()?.tree.nodes ?? []) {
      map.set(n.id, n);
    }
    return map;
  });

  readonly rootNodes = computed(() => {
    const nodes = this.activeCluster()?.tree.nodes ?? [];
    const byId = this.nodesById();
    return nodes.filter((n) => !n.parent_id || !byId.has(n.parent_id));
  });

  readonly maxLevel = computed(() => {
    const nodes = this.activeCluster()?.tree.nodes ?? [];
    return nodes.reduce((m, n) => Math.max(m, n.level), 0);
  });

  readonly levelHeaders = computed(() => {
    const max = this.maxLevel();
    const out: number[] = [];
    for (let i = 1; i <= max; i++) out.push(i);
    return out;
  });

  readonly groupedItemCount = computed(() => {
    const placed = new Set<string>();
    for (const n of this.activeCluster()?.tree.nodes ?? []) {
      for (const iid of n.item_ids) placed.add(iid);
    }
    return placed.size;
  });

  readonly canMergeSelected = computed(() => {
    const nCount = this.selectedNodeIds().size;
    const iCount = this.selectedItemIds().size;
    return nCount >= 2 || (nCount >= 1 && iCount >= 1);
  });

  readonly hasAncestorDescendantSelection = computed<boolean>(() => {
    const selected = this.selectedNodeIds();
    if (selected.size < 2) return false;
    const nodes = this.activeCluster()?.tree.nodes ?? [];
    for (const id of selected) {
      const desc = computeNodeDescendantIds(nodes, id);
      for (const other of selected) {
        if (other !== id && desc.has(other)) return true;
      }
    }
    return false;
  });

  readonly allUngroupedSelected = computed(() => {
    const ungrouped = this.activeCluster()?.ungrouped_ids ?? [];
    if (ungrouped.length === 0) return false;
    const sel = this.selectedItemIds();
    return ungrouped.every((id) => sel.has(id));
  });

  readonly selectedSuggestionCount = computed(
    () => this.suggestions().filter((s) => s.selected).length,
  );

  constructor() {
    let lastManualFocusTick = 0;
    afterRenderEffect(() => {
      const tick = this.manualFocusTick();
      const el = this.manualLabelInput()?.nativeElement;
      if (!this.manualFormMode() || tick === lastManualFocusTick || !el) return;
      lastManualFocusTick = tick;
      scrollIntoViewRespectingMotion(el, { block: 'center' });
      el.focus?.();
    });

    let lastClusterRenameTick = 0;
    afterRenderEffect(() => {
      const tick = this.clusterRenameFocusTick();
      const el = this.clusterRenameInput()?.nativeElement;
      if (this.clusterAction() !== 'rename' || tick === lastClusterRenameTick || !el) return;
      lastClusterRenameTick = tick;
      el.focus?.();
      el.select?.();
    });

    let lastNodeRenameTick = 0;
    afterRenderEffect(() => {
      const tick = this.nodeRenameFocusTick();
      const el = this.treeView()?.nodeRenameInput()?.nativeElement;
      if (!this.renamingNodeId() || tick === lastNodeRenameTick || !el) return;
      lastNodeRenameTick = tick;
      el.focus?.();
      el.select?.();
    });

    let lastInitialGroupsFocusTick = 0;
    afterRenderEffect(() => {
      const tick = this.initialGroupsFocusTick();
      const el = this.wizardView()?.initialGroupPromptInput()?.nativeElement;
      if (!this.initialGroupsPopOpen() || tick === lastInitialGroupsFocusTick || !el) return;
      lastInitialGroupsFocusTick = tick;
      el.focus?.();
    });

    let lastMergePopFocusTick = 0;
    afterRenderEffect(() => {
      const tick = this.mergePopFocusTick();
      const el = this.mergePromptInput()?.nativeElement;
      if (!this.mergePopOpen() || tick === lastMergePopFocusTick || !el) return;
      lastMergePopFocusTick = tick;
      el.focus?.();
    });

    effect(() => {
      const type = this.newItemType();
      const scopeLabel = this.wizardScopeSummary();
      const customTypes = this.ws.customClaimTypes();
      if (!untracked(() => this.titleTouched())) {
        untracked(() => this.newTitle.set(`${itemTypeLabel(type, customTypes)} — ${scopeLabel}`));
      }
    });

    effect((onCleanup) => {
      const visible = this.creating() || (this.clusters().length === 0 && !this.activeCluster());
      this.newItemType();
      this.selectedReviewIds();
      this.selectedCollectionNames();
      this.selectedSourceIds();
      if (!visible) return;
      const timer = setTimeout(() => {
        void this.previewSeeds();
      }, 100);
      onCleanup(() => clearTimeout(timer));
    });

    effect(() => {
      const list = this.clusters();
      const cur = untracked(() => this.activeCluster());
      if (!cur) {
        this.lastActiveClusterId = '';
        this.lastActiveUpdatedAt = '';
        return;
      }
      const hit = list.find((c) => String(c['id']) === cur.id || String(c['slug']) === cur.slug);
      if (!hit) {
        this.lastActiveClusterId = '';
        this.lastActiveUpdatedAt = '';
        untracked(() => {
          this.activeCluster.set(null);
          this.clusterAction.set('');
        });
        return;
      }
      const nextUpdatedAt = String(hit['updated_at'] ?? '');
      if (this.lastActiveClusterId !== cur.id) {
        this.lastActiveClusterId = cur.id;
        this.lastActiveUpdatedAt = nextUpdatedAt;
        return;
      }
      if (!this.lastActiveUpdatedAt) {
        this.lastActiveUpdatedAt = nextUpdatedAt;
        return;
      }
      if (nextUpdatedAt && nextUpdatedAt !== this.lastActiveUpdatedAt) {
        this.lastActiveUpdatedAt = nextUpdatedAt;
        untracked(() => {
          if (!this.mutating()) {
            void this.openCluster(cur.slug || cur.id, true);
          }
        });
      }
    });
  }

  itemTypeLabel(itemType: string): string {
    return itemTypeLabel(itemType, this.ws.customClaimTypes());
  }

  listClusterCounts(c: Record<string, unknown>): string {
    return formatClusterListCounts(c);
  }

  startCreating(): void {
    ++this.suggestSeq;
    this.suggestLoading.set(false);
    this.suggestLoadingLabel.set('');
    this.error.set('');
    this.creating.set(true);
    this.initialGroupsPopOpen.set(false);
    this.mergePopOpen.set(false);
    this.initialGroupPrompt = '';
    this.titleTouched.set(false);
    this.excludedPreviewIds.set(new Set());
    this.previewExpanded.set(false);
    this.newTitle.set(`${this.itemTypeLabel(this.newItemType())} — ${this.wizardScopeSummary()}`);
  }

  selectNewItemType(itemType: string): void {
    this.newItemType.set(itemType);
    this.excludedPreviewIds.set(new Set());
  }

  toggleReviewScope(id: string): void {
    this.selectedReviewIds.update((set) => {
      const next = new Set(set);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    this.excludedPreviewIds.set(new Set());
  }

  toggleCollectionScope(name: string): void {
    this.selectedCollectionNames.update((set) => {
      const next = new Set(set);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
    this.excludedPreviewIds.set(new Set());
  }

  toggleSourceScope(id: string): void {
    this.selectedSourceIds.update((set) => {
      const next = new Set(set);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    this.excludedPreviewIds.set(new Set());
  }

  clearWizardScope(): void {
    this.selectedReviewIds.set(new Set());
    this.selectedCollectionNames.set(new Set());
    this.selectedSourceIds.set(new Set());
    this.excludedPreviewIds.set(new Set());
  }

  togglePreviewSeed(itemId: string): void {
    this.excludedPreviewIds.update((set) => {
      const next = new Set(set);
      if (next.has(itemId)) next.delete(itemId);
      else next.add(itemId);
      return next;
    });
  }

  onWizardTitleInput(val: string): void {
    this.titleTouched.set(true);
    this.newTitle.set(val);
  }

  async previewSeeds(): Promise<void> {
    const seq = ++this.previewSeq;
    this.previewLoading.set(true);
    try {
      const scope = buildSeedScope(
        this.selectedReviewIds(),
        this.selectedCollectionNames(),
        this.selectedSourceIds(),
      );
      const res = await this.api.client.POST('/api/synthesis/clusters/preview-seeds', {
        body: {
          item_type: this.newItemType(),
          scope,
        },
      });
      if (seq !== this.previewSeq) return;
      if (res.error) {
        this.previewItems.set([]);
        return;
      }
      const data = res.data as Record<string, unknown> | undefined;
      const rawItems = Array.isArray(data?.['items']) ? (data!['items'] as Record<string, unknown>[]) : [];
      this.previewItems.set(mapRawSeedItems(rawItems));
    } catch {
      if (seq === this.previewSeq) this.previewItems.set([]);
    } finally {
      if (seq === this.previewSeq) this.previewLoading.set(false);
    }
  }

  async createCluster(mode: 'blank' | 'auto', opts?: { toastMessage?: string }): Promise<boolean> {
    const title = this.newTitle().trim();
    if (!title || this.wizardTitleCollision() || this.mutating()) return false;
    const slug = this.slugify(title) || 'cluster';
    const itemType = this.newItemType();
    const scope = buildSeedScope(
      this.selectedReviewIds(),
      this.selectedCollectionNames(),
      this.selectedSourceIds(),
    );
    const seedIds = this.excludedPreviewIds().size > 0 ? this.activeSeedIds() : null;
    const seedCount = this.activeSeedCount();
    const groupsCount = Math.max(2, Math.min(6, Math.round(Math.sqrt(seedCount || 4))));

    this.mutating.set(true);
    this.error.set('');
    try {
      const res = await this.api.client.POST('/api/synthesis/clusters', {
        body: {
          slug,
          title,
          kind: itemType === 'question' ? 'rqs' : 'claims',
          item_type: itemType,
          mode,
          seed_ids: seedIds,
          groups_count: groupsCount,
          scope,
        },
      });
      if (res.error) {
        this.error.set(extractError(res.error, 'Could not create dendrogram'));
        return false;
      }
      this.creating.set(false);
      this.titleTouched.set(false);
      this.excludedPreviewIds.set(new Set());
      this.changed.emit();
      const opened = await this.openCluster(slug);
      if (opened) {
        this.toast.show(
          opts?.toastMessage ?? (mode === 'blank' ? 'Blank dendrogram created' : 'Dendrogram created'),
          'success',
        );
      }
      return opened;
    } catch {
      this.error.set('Could not create dendrogram — network error');
      return false;
    } finally {
      this.mutating.set(false);
    }
  }

  async createWithInitialGroups(): Promise<void> {
    this.initialGroupsPopOpen.set(false);
    const guidance = this.initialGroupPrompt;
    const toastMessage =
      !this.previewLoading() && this.activeSeedCount() < 2
        ? 'Dendrogram created'
        : 'Dendrogram created — generating initial groups…';
    const created = await this.createCluster('blank', { toastMessage });
    if (!created) return;
    this.initialGroupPrompt = '';
    const loadedCount = this.activeCluster()?.ungrouped_ids.length ?? 0;
    if (loadedCount >= 2) {
      await this.suggestUngrouped(false, guidance, 'Generating initial groups…');
    } else {
      this.suggestionNote.set('Need at least 2 seed items to generate initial groups.');
    }
  }

  async confirmSuggestMerge(): Promise<void> {
    this.mergePopOpen.set(false);
    await this.suggestMerge();
  }

  async openCluster(ref: string, silent = false): Promise<boolean> {
    if (!ref) return false;
    if (!silent) {
      ++this.suggestSeq;
      this.suggestLoading.set(false);
      this.suggestLoadingLabel.set('');
      this.error.set('');
      this.creating.set(false);
      this.initialGroupsPopOpen.set(false);
      this.mergePopOpen.set(false);
      this.mergePrompt = '';
      this.ungroupPrompt = '';
      this.altPrompt = '';
      this.initialGroupPrompt = '';
      this.clusterAction.set('');
      this.clearSelection();
      this.manualFormMode.set('');
      this.renamingNodeId.set('');
      this.dismissSuggestions();
      this.previousGroupings.set([]);
    }
    const seq = ++this.clusterLoadSeq;
    try {
      const res = await this.api.client.GET('/api/clusters/{ref}', {
        params: { path: { ref } },
      });
      if (seq !== this.clusterLoadSeq) return false;
      if (res.data) {
        const detail = normalizeClusterDetail(res.data as Record<string, unknown>);
        this.lastActiveClusterId = detail.id;
        this.lastActiveUpdatedAt = detail.updated_at;
        this.activeCluster.set(detail);
        return true;
      } else if (res.error && !silent) {
        this.error.set(extractError(res.error, 'Could not load dendrogram'));
      }
      return false;
    } catch {
      if (seq === this.clusterLoadSeq && !silent) {
        this.error.set('Could not load dendrogram — network error');
      }
      return false;
    }
  }

  startRenameCluster(cl: ClusterDetail): void {
    this.clusterRenameDraft = cl.title;
    this.clusterAction.set('rename');
    this.clusterRenameFocusTick.update((n) => n + 1);
  }

  async confirmRenameCluster(cl: ClusterDetail): Promise<void> {
    const nextTitle = this.clusterRenameDraft.trim();
    const ref = cl.slug || cl.id;
    if (!nextTitle || !ref || this.mutating()) return;
    this.mutating.set(true);
    try {
      const res = await this.api.client.PATCH('/api/clusters/{ref}', {
        params: { path: { ref } },
        body: { title: nextTitle },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Rename failed'), 'error');
        return;
      }
      this.clusterAction.set('');
      this.activeCluster.update((cur) => (cur ? { ...cur, title: nextTitle } : cur));
      this.toast.show('Dendrogram renamed', 'success');
      this.changed.emit();
    } catch (err) {
      this.toast.show(extractError(err, 'Rename failed'), 'error');
    } finally {
      this.mutating.set(false);
    }
  }

  async confirmDeleteCluster(cl: ClusterDetail): Promise<void> {
    const ref = cl.slug || cl.id;
    if (!ref || this.mutating()) return;
    this.mutating.set(true);
    try {
      const res = await this.api.client.DELETE('/api/clusters/{ref}', {
        params: { path: { ref } },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Delete failed'), 'error');
        return;
      }
      this.clusterAction.set('');
      this.activeCluster.set(null);
      this.clearSelection();
      this.dismissSuggestions();
      this.toast.show('Dendrogram deleted', 'success');
      this.changed.emit();
    } catch (err) {
      this.toast.show(extractError(err, 'Delete failed'), 'error');
    } finally {
      this.mutating.set(false);
    }
  }

  private async runEdit(
    op:
      | 'create_node'
      | 'rename_node'
      | 'approve_node'
      | 'dissolve_node'
      | 'merge_nodes'
      | 'move_item'
      | 'reparent_node'
      | 'drop_item'
      | 'restore_item'
      | 'apply_suggestions'
      | 'sync_seeds',
    payload: Record<string, unknown>,
    successMsg: string,
  ): Promise<boolean> {
    const cl = this.activeCluster();
    if (!cl || this.mutating()) return false;
    const ref = cl.slug || cl.id;
    this.mutating.set(true);
    try {
      const res = await this.api.client.POST('/api/clusters/{ref}/edit', {
        params: { path: { ref } },
        body: { op, payload },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Dendrogram edit failed'), 'error');
        return false;
      }
      if (res.data) {
        ++this.clusterLoadSeq;
        const detail = normalizeClusterDetail(res.data as Record<string, unknown>);
        this.lastActiveClusterId = detail.id;
        this.lastActiveUpdatedAt = detail.updated_at;
        this.activeCluster.set(detail);
      }
      this.toast.show(successMsg, 'success');
      this.changed.emit();
      return true;
    } finally {
      this.mutating.set(false);
    }
  }

  async syncSeeds(): Promise<void> {
    await this.runEdit('sync_seeds', {}, 'Seeds synced');
  }

  toggleNodeSelect(nodeId: string): void {
    this.selectedNodeIds.update((set) => {
      const next = new Set(set);
      if (next.has(nodeId)) next.delete(nodeId);
      else next.add(nodeId);
      return next;
    });
  }

  toggleItemSelect(itemId: string): void {
    this.selectedItemIds.update((set) => {
      const next = new Set(set);
      if (next.has(itemId)) next.delete(itemId);
      else next.add(itemId);
      return next;
    });
  }

  toggleSelectAllUngrouped(): void {
    const ungrouped = this.activeCluster()?.ungrouped_ids ?? [];
    if (this.allUngroupedSelected()) {
      this.selectedItemIds.set(new Set());
    } else {
      this.selectedItemIds.set(new Set(ungrouped));
    }
  }

  clearSelection(): void {
    this.selectedNodeIds.set(new Set());
    this.selectedItemIds.set(new Set());
  }

  openManualGroupForm(mode: 'group' | 'merge'): void {
    if (mode === 'merge' && this.hasAncestorDescendantSelection()) {
      this.toast.show('Cannot merge a node with its own ancestor or descendant', 'error');
      return;
    }
    this.manualNodeLabel = '';
    this.manualNodeDesc = '';
    this.manualFormMode.set(mode);
    this.manualFocusTick.update((n) => n + 1);
  }

  async submitManualGroup(): Promise<void> {
    const label = this.manualNodeLabel.trim();
    if (!label) return;
    const mode = this.manualFormMode();
    if (mode === 'merge' && this.hasAncestorDescendantSelection()) {
      this.toast.show('Cannot merge a node with its own ancestor or descendant', 'error');
      return;
    }
    const description = this.manualNodeDesc.trim();
    const nodeIds = mode === 'group' ? [] : Array.from(this.selectedNodeIds());
    const itemIds = Array.from(this.selectedItemIds());

    let ok = false;
    if (mode === 'merge' && nodeIds.length >= 2 && itemIds.length === 0) {
      ok = await this.runEdit(
        'merge_nodes',
        { node_ids: nodeIds, label, description },
        'Nodes merged into next level',
      );
    } else {
      ok = await this.runEdit(
        'create_node',
        { label, description, child_node_ids: nodeIds, item_ids: itemIds },
        nodeIds.length > 0 ? 'Merged into new parent node' : 'Group created',
      );
    }
    if (ok) {
      this.manualFormMode.set('');
      this.manualNodeLabel = '';
      this.manualNodeDesc = '';
      if (mode === 'group') {
        this.selectedItemIds.set(new Set());
      } else {
        this.clearSelection();
      }
    }
  }

  startRenameNode(node: DendrogramNode): void {
    this.renamingNodeId.set(node.id);
    this.renameNodeLabel = node.label;
    this.renameNodeDesc = node.description;
    this.nodeRenameFocusTick.update((n) => n + 1);
  }

  async confirmRenameNode(nodeId: string): Promise<void> {
    const label = this.renameNodeLabel.trim();
    if (!label) return;
    const ok = await this.runEdit(
      'rename_node',
      { node_id: nodeId, label, description: this.renameNodeDesc.trim() },
      'Node updated',
    );
    if (ok) this.renamingNodeId.set('');
  }

  async approveNode(nodeId: string): Promise<void> {
    await this.runEdit('approve_node', { node_id: nodeId }, 'Node approved (yours)');
  }

  async dissolveNode(nodeId: string): Promise<void> {
    const ok = await this.runEdit('dissolve_node', { node_id: nodeId }, 'Node dissolved');
    if (ok) {
      this.selectedNodeIds.update((s) => {
        const next = new Set(s);
        next.delete(nodeId);
        return next;
      });
    }
  }

  async reparentNode(nodeId: string, parentId: string): Promise<void> {
    await this.runEdit(
      'reparent_node',
      { node_id: nodeId, parent_id: parentId || null },
      parentId ? 'Node moved under parent' : 'Node moved to top level',
    );
  }

  async moveItem(itemId: string, toNodeId: string): Promise<void> {
    await this.runEdit(
      'move_item',
      { item_id: itemId, to_node_id: toNodeId || null },
      toNodeId ? 'Item moved' : 'Item returned to ungrouped',
    );
  }

  async onMoveItemSelect(itemId: string, targetNodeId: string, selectEl?: HTMLSelectElement): Promise<void> {
    if (!targetNodeId) return;
    try {
      await this.moveItem(itemId, targetNodeId);
    } finally {
      if (selectEl) selectEl.value = '';
    }
  }

  async onAddToGroupSelect(itemId: string, targetNodeId: string, selectEl?: HTMLSelectElement): Promise<void> {
    if (!targetNodeId) return;
    try {
      await this.moveItem(itemId, targetNodeId);
    } finally {
      if (selectEl) selectEl.value = '';
    }
  }

  async dropItem(itemId: string): Promise<void> {
    const ok = await this.runEdit('drop_item', { item_id: itemId }, 'Item excluded');
    if (ok) {
      this.selectedItemIds.update((s) => {
        const next = new Set(s);
        next.delete(itemId);
        return next;
      });
    }
  }

  async restoreItem(itemId: string): Promise<void> {
    await this.runEdit('restore_item', { item_id: itemId }, 'Item restored to ungrouped');
  }

  async suggestMerge(customPrompt?: string, alternative = false): Promise<void> {
    const cl = this.activeCluster();
    if (!cl || this.suggestLoading()) return;
    const ref = cl.slug || cl.id;
    const seq = ++this.suggestSeq;
    const targetClusterId = cl.id;
    this.suggestMode.set('merge');
    this.suggestLoadingLabel.set('Generating merge suggestions…');
    this.suggestLoading.set(true);
    this.error.set('');
    try {
      const nodeIds = this.selectedNodeIds().size > 0 ? Array.from(this.selectedNodeIds()) : null;
      const itemIds = this.selectedItemIds().size > 0 ? Array.from(this.selectedItemIds()) : null;
      const prev = alternative && this.previousGroupings().length > 0 ? this.previousGroupings() : null;
      const body = {
        node_ids: nodeIds,
        item_ids: itemIds,
        prompt: (customPrompt ?? this.mergePrompt).trim(),
        previous_groups: prev,
        model: this.llmModel() || null,
      };
      const res = await this.api.client.POST('/api/clusters/{ref}/suggest-merge', {
        params: { path: { ref } },
        body,
      });
      if (seq !== this.suggestSeq || this.activeCluster()?.id !== targetClusterId) return;
      if (res.error) {
        this.error.set(extractError(res.error, 'Could not generate merge suggestions'));
        return;
      }
      this.ingestSuggestionResponse(res.data as Record<string, unknown>);
    } catch {
      if (seq === this.suggestSeq && this.activeCluster()?.id === targetClusterId) {
        this.error.set('Could not generate merge suggestions — network error');
      }
    } finally {
      if (seq === this.suggestSeq) {
        this.suggestLoading.set(false);
        this.suggestLoadingLabel.set('');
      }
    }
  }

  async suggestUngrouped(
    alternative = false,
    customPrompt?: string,
    loadingLabel = 'Generating grouping suggestions…',
  ): Promise<void> {
    const cl = this.activeCluster();
    if (!cl || this.suggestLoading()) return;
    const ref = cl.slug || cl.id;
    const seq = ++this.suggestSeq;
    const targetClusterId = cl.id;
    this.suggestMode.set('group');
    this.suggestLoadingLabel.set(loadingLabel);
    this.suggestLoading.set(true);
    this.error.set('');
    try {
      const itemIds = this.selectedItemIds().size > 0 ? Array.from(this.selectedItemIds()) : null;
      const prev = alternative && this.previousGroupings().length > 0 ? this.previousGroupings() : null;
      const res = await this.api.client.POST('/api/clusters/{ref}/suggest-group', {
        params: { path: { ref } },
        body: {
          item_ids: itemIds,
          prompt: (customPrompt ?? this.ungroupPrompt).trim(),
          previous_groups: prev,
          model: this.llmModel() || null,
        },
      });
      if (seq !== this.suggestSeq || this.activeCluster()?.id !== targetClusterId) return;
      if (res.error) {
        this.error.set(extractError(res.error, 'Could not generate grouping suggestions'));
        return;
      }
      this.ingestSuggestionResponse(res.data as Record<string, unknown>);
    } catch {
      if (seq === this.suggestSeq && this.activeCluster()?.id === targetClusterId) {
        this.error.set('Could not generate grouping suggestions — network error');
      }
    } finally {
      if (seq === this.suggestSeq) {
        this.suggestLoading.set(false);
        this.suggestLoadingLabel.set('');
      }
    }
  }

  private ingestSuggestionResponse(data: Record<string, unknown> | undefined): void {
    const rawList = Array.isArray(data?.['suggestions'])
      ? (data!['suggestions'] as Record<string, unknown>[])
      : [];
    const mapped: DendrogramSuggestion[] = rawList.map((s) => ({
      label: String(s['label'] ?? 'Proposed group'),
      description: String(s['description'] ?? ''),
      rationale: String(s['rationale'] ?? ''),
      child_node_ids: Array.isArray(s['child_node_ids']) ? (s['child_node_ids'] as unknown[]).map(String) : [],
      item_ids: Array.isArray(s['item_ids']) ? (s['item_ids'] as unknown[]).map(String) : [],
      selected: true,
    }));
    this.suggestions.set(mapped);
    this.suggestionModel.set(String(data?.['model'] ?? ''));
    this.suggestionNote.set(String(data?.['note'] ?? (mapped.length === 0 ? 'No grouping suggestions were returned.' : '')));
    if (mapped.length > 0) {
      this.previousGroupings.set(
        mapped.map((m) => ({
          label: m.label,
          description: m.description,
          item_ids: m.item_ids,
          child_node_ids: m.child_node_ids,
        })),
      );
    }
  }

  toggleSuggestion(idx: number): void {
    this.suggestions.update((list) =>
      list.map((s, i) => (i === idx ? { ...s, selected: !s.selected } : s)),
    );
  }

  updateSuggestionField(idx: number, field: 'label' | 'description', value: string): void {
    this.suggestions.update((list) =>
      list.map((s, i) => (i === idx ? { ...s, [field]: value } : s)),
    );
  }

  async requestAlternativeGrouping(): Promise<void> {
    const prompt = this.altPrompt.trim() || this.ungroupPrompt.trim() || this.mergePrompt.trim();
    if (this.suggestMode() === 'merge') {
      const altGuidance = prompt
        ? `Propose an alternative grouping different from the previous suggestion: ${prompt}`
        : 'Propose a genuinely different alternative grouping angle.';
      await this.suggestMerge(altGuidance, true);
    } else {
      await this.suggestUngrouped(true, prompt);
    }
  }

  async applySelectedSuggestions(): Promise<void> {
    const chosen = this.suggestions()
      .filter((s) => s.selected && s.label.trim())
      .map((s) => ({
        label: s.label.trim(),
        description: s.description.trim(),
        child_node_ids: s.child_node_ids,
        item_ids: s.item_ids,
      }));
    if (chosen.length === 0) return;
    const ok = await this.runEdit(
      'apply_suggestions',
      {
        groups: chosen,
        accept_as_human: true,
        origin_model: this.suggestionModel() || null,
      },
      `Applied ${chosen.length} group${chosen.length === 1 ? '' : 's'}`,
    );
    if (ok) {
      this.dismissSuggestions();
      this.clearSelection();
    }
  }

  dismissSuggestions(): void {
    ++this.suggestSeq;
    this.suggestLoading.set(false);
    this.suggestLoadingLabel.set('');
    this.suggestions.set([]);
    this.suggestionNote.set('');
    this.suggestionModel.set('');
  }

  childNodes(parentId: string): DendrogramNode[] {
    return (this.activeCluster()?.tree.nodes ?? []).filter((n) => n.parent_id === parentId);
  }

  totalLeafCount(nodeId: string): number {
    const nodes = this.activeCluster()?.tree.nodes ?? [];
    const desc = computeNodeDescendantIds(nodes, nodeId);
    let total = 0;
    for (const n of nodes) {
      if (desc.has(n.id)) total += n.item_ids.length;
    }
    return total;
  }

  reparentTargets(nodeId: string): DendrogramNode[] {
    const nodes = this.activeCluster()?.tree.nodes ?? [];
    const forbidden = computeNodeDescendantIds(nodes, nodeId);
    return nodes.filter((n) => !forbidden.has(n.id));
  }

  otherNodesForMove(currentNodeId: string): DendrogramNode[] {
    return (this.activeCluster()?.tree.nodes ?? []).filter((n) => n.id !== currentNodeId);
  }

  nodeLabel(nodeId: string): string {
    return this.nodesById().get(nodeId)?.label ?? nodeId;
  }

  seedItem(itemId: string): SeedItem | undefined {
    return this.activeCluster()?.seed_items[itemId];
  }

  seedText(itemId: string): string {
    return this.seedItem(itemId)?.text ?? itemId;
  }

  openSeedCite(itemId: string): void {
    const item = this.seedItem(itemId);
    if (item?.kind === 'quote' && item.quote_id) {
      this.openCite.emit(item.quote_id);
      return;
    }
    this.openCite.emit(itemId);
  }
}

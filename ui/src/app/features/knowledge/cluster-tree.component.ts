import { NgTemplateOutlet } from '@angular/common';
import { Component, ElementRef, input, output, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { OwnerBadgeComponent } from '../../shared/owner-badge.component';
import type { DendrogramNode, SeedItem } from './cluster-dendrogram-helpers';

@Component({
  selector: 'lk-cluster-tree',
  standalone: true,
  imports: [NgTemplateOutlet, FormsModule, OwnerBadgeComponent],
  template: `
    <section class="card tree-card">
      <div class="row between mb-xs">
        <h3 class="mb-0">Dendrogram Tree</h3>
        @if (rootNodes().length > 0) {
          <span class="muted tiny-hint">Leaves &amp; subgroups (left) merge into higher-level themes (right)</span>
        }
      </div>

      @if (rootNodes().length === 0) {
        <div class="empty tree-empty">
          No groups yet. Select ungrouped items below to create Level 1 groups manually, or ask the LLM to suggest a grouping.
        </div>
      } @else {
        @if (levelHeaders().length > 1) {
          <div class="level-legend">
            @for (lv of levelHeaders(); track lv) {
              <span class="chip level-chip">Level {{ lv }}{{ lv === 1 ? ' · Groups' : ' · Themes' }}</span>
            }
          </div>
        }
        <div class="dendro-scroll">
          <div class="dendro-forest" [class.single-level]="maxLevel() <= 1">
            @for (root of rootNodes(); track root.id) {
              <div class="dendro-root-row">
                <ng-container *ngTemplateOutlet="dendroBranch; context: { $implicit: root }" />
              </div>
            }
          </div>
        </div>
      }
    </section>

    <ng-template #dendroBranch let-node>
      @let kids = childNodesFn()(node.id);
      <div class="dendro-branch">
        @if (kids.length > 0) {
          <div class="dendro-children">
            @for (child of kids; track child.id) {
              <div class="dendro-child-row">
                <ng-container *ngTemplateOutlet="dendroBranch; context: { $implicit: child }" />
              </div>
            }
          </div>
        }

        <div [class.dendro-parent-wrap]="kids.length > 0">
          <article class="node-card" [class.node-selected]="selectedNodeIds().has(node.id)">
            @if (renamingNodeId() === node.id) {
              <form class="stack-xs" (ngSubmit)="confirmRenameNode.emit(node.id)" (keydown.escape)="cancelRenameNode.emit()">
                <input
                  #nodeRenameInput
                  type="text"
                  [ngModel]="renameNodeLabel()"
                  (ngModelChange)="renameNodeLabelChange.emit($event)"
                  name="dRnLbl"
                  aria-label="Node label"
                  required
                />
                <textarea
                  rows="2"
                  class="full-textarea"
                  [ngModel]="renameNodeDesc()"
                  (ngModelChange)="renameNodeDescChange.emit($event)"
                  name="dRnDesc"
                  placeholder="Description (optional)"
                  aria-label="Node description"
                ></textarea>
                <div class="row end">
                  <button type="button" class="ghost sm" (click)="cancelRenameNode.emit()">Cancel</button>
                  <button type="submit" class="primary sm" [disabled]="!renameNodeLabel().trim() || mutating()">Save</button>
                </div>
              </form>
            } @else {
              <div class="row between node-head">
                <label class="row node-check-title">
                  <input
                    type="checkbox"
                    [checked]="selectedNodeIds().has(node.id)"
                    (change)="toggleNodeSelect.emit(node.id)"
                    [attr.aria-label]="'Select node ' + node.label"
                  />
                  <span class="chip level-badge">L{{ node.level }}</span>
                  <strong class="node-title">{{ node.label }}</strong>
                </label>
                <div class="row nowrap node-badges">
                  <span class="chip tiny-chip">{{ totalLeafCountFn()(node.id) }}</span>
                  <lk-owner-badge
                    [owner]="node.owner"
                    [originActor]="node.origin_actor"
                    [originModel]="node.origin_model"
                  />
                </div>
              </div>

              @if (node.description) {
                <p class="muted tiny-hint node-desc">{{ node.description }}</p>
              }

              <div class="row node-actions">
                @if (node.owner !== 'human') {
                  <button type="button" class="ghost sm ok-link" [disabled]="mutating()" (click)="approveNode.emit(node.id)">
                    ✓ Approve
                  </button>
                }
                <button type="button" class="ghost sm" (click)="startRenameNode.emit(node)">Rename</button>
                <button type="button" class="ghost sm" [disabled]="mutating()" (click)="dissolveNode.emit(node.id)" title="Ungroup without deleting items">
                  Dissolve
                </button>
                @let targets = reparentTargetsFn()(node.id);
                @if (targets.length > 0 || node.parent_id) {
                  <select
                    class="compact-select"
                    [disabled]="mutating()"
                    [ngModel]="node.parent_id || ''"
                    (ngModelChange)="reparentNode.emit({ nodeId: node.id, parentId: $event })"
                    [name]="'rp_' + node.id"
                    aria-label="Reparent node"
                  >
                    <option value="">Top level</option>
                    @for (t of targets; track t.id) {
                      <option [value]="t.id">Under: {{ t.label }}</option>
                    }
                  </select>
                }
              </div>

              @if (node.item_ids.length > 0) {
                <div class="node-leaves">
                  @for (iid of node.item_ids; track iid) {
                    @let item = seedItemFn()(iid);
                    <div class="leaf-row">
                      <div class="leaf-body">
                        <button type="button" class="link-btn leaf-text" (click)="openSeedCite.emit(iid)">
                          {{ item ? item.text : iid }}
                        </button>
                        @if (item && (item.source_title || item.year)) {
                          <div class="muted tiny-hint">
                            {{ item.source_title }}@if (item.year) { ({{ item.year }})}
                          </div>
                        }
                      </div>
                      <div class="row leaf-ctrls">
                        @let otherNodes = otherNodesForMoveFn()(node.id);
                        @if (otherNodes.length > 0) {
                          <select
                            #moveSel
                            class="compact-select"
                            [disabled]="mutating()"
                            [name]="'mv_' + node.id + '_' + iid"
                            aria-label="Move item to another group"
                            (change)="moveItemSelect.emit({ itemId: iid, targetNodeId: moveSel.value, selectEl: moveSel })"
                          >
                            <option value="">Move…</option>
                            @for (on of otherNodes; track on.id) {
                              <option [value]="on.id">{{ on.label }}</option>
                            }
                          </select>
                        }
                        <button type="button" class="ghost sm" [disabled]="mutating()" (click)="ungroupItem.emit(iid)" title="Return item to Ungrouped tray">
                          Ungroup
                        </button>
                        <button type="button" class="ghost sm danger-link" [disabled]="mutating()" (click)="dropItem.emit(iid)" title="Exclude item from dendrogram">
                          Exclude
                        </button>
                      </div>
                    </div>
                  }
                </div>
              }
            }
          </article>
        </div>
      </div>
    </ng-template>
  `,
  styles: [`
    .tiny-chip { font-size: 0.72rem; padding: 0.05rem 0.4rem; }
    .tiny-hint { font-size: 0.78rem; }
    .full-textarea { width: 100%; resize: vertical; line-height: 1.4; font-size: 0.84rem; min-height: 52px; }
    .danger-link { color: var(--danger-fg); }
    .ok-link { color: var(--ok-fg); }
    .tree-card { margin-bottom: 0; }
    .tree-empty { padding: 1.2rem; }
    .level-legend { display: flex; gap: 0.4rem; flex-wrap: wrap; margin-bottom: 0.6rem; }
    .level-chip { font-size: 0.74rem; background: var(--surface-2); }
    .dendro-scroll { overflow-x: auto; padding: 0.35rem 0.15rem; }
    .dendro-forest { display: flex; flex-direction: column; gap: 0.85rem; min-width: max-content; }
    .dendro-forest.single-level { min-width: 0; width: 100%; }
    .dendro-forest.single-level .dendro-root-row,
    .dendro-forest.single-level .dendro-branch,
    .dendro-forest.single-level .dendro-branch > div { width: 100%; }
    .dendro-forest.single-level .node-card { width: 100%; max-width: 100%; }
    .dendro-root-row { display: flex; align-items: center; }
    .dendro-branch { display: flex; flex-direction: row; align-items: center; }
    .dendro-children { display: flex; flex-direction: column; position: relative; }
    .dendro-child-row {
      display: flex;
      flex-direction: row;
      align-items: center;
      justify-content: flex-end;
      position: relative;
      padding: 0.32rem 1.25rem 0.32rem 0;
    }
    .dendro-child-row::after {
      content: '';
      position: absolute;
      right: 0;
      top: 50%;
      width: 1.25rem;
      border-top: 2px solid var(--border-strong);
    }
    .dendro-child-row::before {
      content: '';
      position: absolute;
      right: 0;
      top: 0;
      bottom: 0;
      border-right: 2px solid var(--border-strong);
    }
    .dendro-child-row:first-child::before { top: 50%; }
    .dendro-child-row:last-child::before { bottom: 50%; }
    .dendro-child-row:only-child::before { display: none; }
    .dendro-parent-wrap { display: flex; align-items: center; position: relative; padding-left: 1.25rem; }
    .dendro-parent-wrap::before {
      content: '';
      position: absolute;
      left: 0;
      top: 50%;
      width: 1.25rem;
      border-top: 2px solid var(--border-strong);
    }

    .node-card {
      width: clamp(300px, 31vw, 370px);
      max-width: 390px;
      padding: 0.65rem 0.78rem;
      border: 1px solid var(--border-strong);
      border-radius: var(--radius-sm);
      background: var(--surface);
      box-shadow: var(--shadow-sm);
      display: flex;
      flex-direction: column;
      gap: 0.35rem;
    }
    .node-selected { border-color: var(--accent); background: var(--accent-soft); }
    .node-head { gap: 0.35rem; align-items: flex-start; }
    .node-check-title { gap: 0.35rem; align-items: center; cursor: pointer; min-width: 0; flex: 1 1 auto; }
    .node-title { font-size: 0.88rem; line-height: 1.3; word-break: break-word; }
    .level-badge { font-size: 0.7rem; padding: 0.04rem 0.35rem; background: var(--surface-2); font-family: var(--font-mono); }
    .node-badges { gap: 0.25rem; flex: 0 0 auto; }
    .node-desc { margin: 0; line-height: 1.35; }
    .node-actions { gap: 0.25rem; flex-wrap: wrap; align-items: center; }
    .node-leaves {
      display: flex;
      flex-direction: column;
      gap: 0.28rem;
      margin-top: 0.2rem;
      padding-top: 0.35rem;
      border-top: 1px solid var(--border);
    }
    .leaf-row {
      display: flex;
      flex-direction: column;
      align-items: stretch;
      gap: 0.28rem;
      padding: 0.32rem 0;
      border-top: 1px solid var(--border);
    }
    .leaf-row:first-child { border-top: 0; padding-top: 0; }
    .leaf-body { width: 100%; min-width: 0; }
    .leaf-text { text-align: left; font-size: 0.82rem; line-height: 1.38; white-space: normal; word-break: break-word; }
    .leaf-ctrls { gap: 0.25rem; flex: 0 0 auto; align-items: center; }
    .leaf-row .leaf-ctrls { width: 100%; justify-content: flex-end; flex-wrap: wrap; }
    .compact-select { min-height: 24px; font-size: 0.76rem; padding: 0 0.35rem; max-width: 148px; }
  `],
})
export class ClusterTreeComponent {
  readonly nodeRenameInput = viewChild<ElementRef<HTMLInputElement>>('nodeRenameInput');

  readonly rootNodes = input<DendrogramNode[]>([]);
  readonly maxLevel = input<number>(0);
  readonly levelHeaders = input<number[]>([]);
  readonly selectedNodeIds = input<ReadonlySet<string>>(new Set());
  readonly renamingNodeId = input<string>('');
  readonly renameNodeLabel = input<string>('');
  readonly renameNodeDesc = input<string>('');
  readonly mutating = input<boolean>(false);

  readonly childNodesFn = input<(parentId: string) => DendrogramNode[]>(() => []);
  readonly totalLeafCountFn = input<(nodeId: string) => number>(() => 0);
  readonly reparentTargetsFn = input<(nodeId: string) => DendrogramNode[]>(() => []);
  readonly otherNodesForMoveFn = input<(nodeId: string) => DendrogramNode[]>(() => []);
  readonly seedItemFn = input<(itemId: string) => SeedItem | undefined>(() => undefined);

  readonly toggleNodeSelect = output<string>();
  readonly startRenameNode = output<DendrogramNode>();
  readonly cancelRenameNode = output<void>();
  readonly confirmRenameNode = output<string>();
  readonly renameNodeLabelChange = output<string>();
  readonly renameNodeDescChange = output<string>();
  readonly approveNode = output<string>();
  readonly dissolveNode = output<string>();
  readonly reparentNode = output<{ nodeId: string; parentId: string }>();
  readonly openSeedCite = output<string>();
  readonly moveItemSelect = output<{ itemId: string; targetNodeId: string; selectEl: HTMLSelectElement }>();
  readonly ungroupItem = output<string>();
  readonly dropItem = output<string>();
}

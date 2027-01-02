import { Component, ElementRef, input, output, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';

export interface CollectionNode {
  id: string;
  parent_id: string | null;
  name: string;
  path: string;
  description: string;
  depth: number;
  child_count: number;
  direct_count: number;
  total_count: number;
  direct_proposed_count?: number;
  proposed_count?: number;
  updated_at: string;
}

@Component({
  selector: 'lk-collections-sidebar',
  standalone: true,
  imports: [FormsModule],
  template: `
    <aside class="col-sidebar" aria-label="Collections tree">
      <div class="side-top">
        <div class="row between">
          <h2>Collections</h2>
          <button type="button" class="primary sm" (click)="openCreate.emit(null)">+ New</button>
        </div>
        <input
          type="search"
          [ngModel]="treeFilter()"
          (ngModelChange)="treeFilterChange.emit($event)"
          name="colTreeFilter"
          placeholder="Filter collections…"
          class="side-search"
          aria-label="Filter collections"
        />
      </div>

      @if (createOpen()) {
        <form class="create-box" (ngSubmit)="submitCreate.emit()">
          <div class="row between">
            <strong>{{ createParentId() ? 'New Sub-collection' : 'New Collection' }}</strong>
            <button type="button" class="ghost sm" (click)="closeCreate.emit()">✕</button>
          </div>
          <input
            #createNameInput
            type="text"
            [ngModel]="newName()"
            (ngModelChange)="newNameChange.emit($event)"
            name="cNewName"
            placeholder="Collection name…"
            required
          />
          @if (createError()) {
            <div class="alert field-alert" role="alert">{{ createError() }}</div>
          }
          <select
            [ngModel]="newParentId()"
            (ngModelChange)="newParentIdChange.emit($event)"
            name="cNewParent"
            aria-label="Parent collection"
          >
            <option value="">Top-level (no parent)</option>
            @for (c of collections(); track c.id) {
              <option [value]="c.id">{{ c.path }}</option>
            }
          </select>
          <textarea
            [ngModel]="newDesc()"
            (ngModelChange)="newDescChange.emit($event)"
            name="cNewDesc"
            rows="2"
            placeholder="Description (guides automatic source matching)…"
          ></textarea>
          <div class="row between">
            <button type="button" class="ghost sm" (click)="closeCreate.emit()">Cancel</button>
            <button type="submit" class="primary sm" [disabled]="!newName().trim() || saving()">
              {{ saving() ? 'Creating…' : 'Create' }}
            </button>
          </div>
        </form>
      }

      <div class="tree-scroll" role="tree" aria-label="Collections hierarchy">
        <button
          type="button"
          role="treeitem"
          class="tree-row virtual-row"
          [class.active]="selectedId() === '__unassigned__'"
          [attr.aria-selected]="selectedId() === '__unassigned__'"
          (click)="selectUnassigned.emit()"
        >
          <span class="tree-caret"></span>
          <span class="tree-name">Unassigned sources</span>
          <span class="tree-cnt mono">{{ unassignedCount() }}</span>
        </button>

        @if (loading() && collections().length === 0) {
          <div class="tree-empty muted">Loading collections…</div>
        } @else if (loadError() && collections().length === 0) {
          <div class="tree-empty">
            <div class="alert">{{ loadError() }}</div>
            <button type="button" class="sm mt-xs" (click)="retryLoad.emit()">Retry</button>
          </div>
        } @else if (visibleTreeNodes().length === 0) {
          <div class="tree-empty muted">
            {{ collections().length === 0 ? 'No collections yet.' : 'No matching collections.' }}
          </div>
        } @else {
          @for (node of visibleTreeNodes(); track node.id) {
            <div
              class="tree-row"
              role="treeitem"
              [attr.aria-selected]="selectedId() === node.id"
              [attr.aria-expanded]="node.child_count > 0 ? !isCollapsed(node.id) : null"
              [class.active]="selectedId() === node.id"
              [style.padding-left.px]="8 + (node.depth - 1) * 16"
            >
              @if (node.child_count > 0) {
                <button
                  type="button"
                  class="tree-caret-btn"
                  (click)="toggleExpand.emit({ id: node.id, event: $event })"
                  [attr.aria-label]="isCollapsed(node.id) ? 'Expand' : 'Collapse'"
                >
                  {{ isCollapsed(node.id) ? '▸' : '▾' }}
                </button>
              } @else {
                <span class="tree-caret"></span>
              }

              <button
                type="button"
                class="tree-select-btn"
                (click)="selectCollection.emit(node.id)"
                [title]="node.path + (node.description ? ' — ' + node.description : '')"
              >
                <span class="tree-name">{{ node.name }}</span>
                <span class="tree-counts">
                  @if ((node.proposed_count ?? 0) > 0) {
                    <span
                      class="tree-proposed mono"
                      [title]="(node.proposed_count ?? 0) + ' AI-proposed ' + ((node.proposed_count ?? 0) === 1 ? 'addition' : 'additions') + ' awaiting review'"
                    >
                      <span aria-hidden="true">+</span>{{ node.proposed_count }}<span class="sr-only"> AI-proposed {{ (node.proposed_count ?? 0) === 1 ? 'addition' : 'additions' }}</span>
                    </span>
                  }
                  <span
                    class="tree-cnt mono"
                    [title]="node.direct_count + ' direct · ' + node.total_count + ' total'"
                  >
                    {{ node.total_count }}<span class="sr-only"> {{ node.total_count === 1 ? 'source' : 'sources' }}</span>
                  </span>
                </span>
              </button>
            </div>
          }
        }
      </div>
    </aside>
  `,
  styles: [`
    :host { display: flex; flex-direction: column; height: 100%; min-height: 0; overflow: hidden; }
    .col-sidebar {
      display: flex;
      flex-direction: column;
      height: 100%;
      min-height: 0;
      border-right: 1px solid var(--border);
      background: var(--surface);
      overflow: hidden;
    }
    .side-top {
      padding: 0.75rem 0.75rem 0.55rem;
      border-bottom: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
    }
    .side-top h2 { margin: 0; font-size: 1rem; }
    .side-search { width: 100%; min-height: 30px; font-size: 0.82rem; }
    .create-box {
      padding: 0.65rem 0.75rem;
      border-bottom: 1px solid var(--border);
      background: var(--surface-2);
      display: flex;
      flex-direction: column;
      gap: 0.45rem;
    }
    .create-box input, .create-box select, .create-box textarea { width: 100%; font-size: 0.82rem; }
    .tree-scroll {
      flex: 1 1 auto;
      overflow-y: auto;
      padding: 0.4rem;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .tree-row {
      display: flex;
      align-items: center;
      gap: 0.2rem;
      border-radius: var(--radius-sm);
      min-height: 32px;
      padding-right: 0.45rem;
    }
    .tree-row:hover { background: var(--hover); }
    .tree-row.active { background: var(--accent-soft); color: var(--accent); }
    .virtual-row {
      width: 100%;
      border: 0;
      background: transparent;
      padding: 0.35rem 0.5rem;
      text-align: left;
      justify-content: flex-start;
      margin-bottom: 0.35rem;
      border-bottom: 1px solid var(--border);
      border-radius: var(--radius-sm);
    }
    .virtual-row .tree-cnt { margin-left: auto; }
    .field-alert { padding: 0.35rem 0.55rem; font-size: 0.78rem; margin: 0; }
    .tree-caret { width: 18px; flex: 0 0 18px; }
    .tree-caret-btn {
      width: 18px;
      height: 22px;
      min-height: 0;
      padding: 0;
      border: 0;
      background: transparent;
      color: var(--muted);
      font-size: 0.78rem;
      flex: 0 0 18px;
    }
    .tree-select-btn {
      flex: 1 1 auto;
      min-width: 0;
      min-height: 28px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.4rem;
      border: 0;
      background: transparent;
      padding: 0.25rem 0.2rem;
      text-align: left;
      color: inherit;
    }
    .tree-select-btn:hover { background: transparent; }
    .tree-name {
      font-size: 0.85rem;
      font-weight: 520;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .tree-counts {
      display: inline-flex;
      align-items: center;
      gap: 0.25rem;
      flex-shrink: 0;
    }
    .tree-proposed {
      font-size: 0.7rem;
      font-weight: 600;
      color: var(--warn-fg);
      background: var(--warn-bg);
      padding: 0.05rem 0.36rem;
      border-radius: 999px;
      flex-shrink: 0;
    }
    .tree-cnt {
      font-size: 0.72rem;
      color: var(--muted);
      padding: 0.05rem 0.4rem;
      border-radius: 999px;
      background: var(--surface-2);
      flex-shrink: 0;
    }
    .tree-empty { padding: 1.2rem 0.5rem; text-align: center; font-size: 0.82rem; }
  `],
})
export class CollectionsSidebarComponent {
  readonly createNameInput = viewChild<ElementRef<HTMLInputElement>>('createNameInput');

  readonly collections = input<CollectionNode[]>([]);
  readonly visibleTreeNodes = input<CollectionNode[]>([]);
  readonly collapsedIds = input<ReadonlySet<string>>(new Set());
  readonly selectedId = input<string>('');
  readonly treeFilter = input<string>('');
  readonly unassignedCount = input<number>(0);
  readonly loading = input<boolean>(false);
  readonly loadError = input<string>('');

  readonly createOpen = input<boolean>(false);
  readonly createParentId = input<string | null>(null);
  readonly newName = input<string>('');
  readonly newParentId = input<string>('');
  readonly newDesc = input<string>('');
  readonly createError = input<string>('');
  readonly saving = input<boolean>(false);

  readonly treeFilterChange = output<string>();
  readonly openCreate = output<string | null>();
  readonly closeCreate = output<void>();
  readonly newNameChange = output<string>();
  readonly newParentIdChange = output<string>();
  readonly newDescChange = output<string>();
  readonly submitCreate = output<void>();
  readonly selectUnassigned = output<void>();
  readonly selectCollection = output<string>();
  readonly toggleExpand = output<{ id: string; event: Event }>();
  readonly retryLoad = output<void>();

  isCollapsed(id: string): boolean {
    return this.collapsedIds().has(id);
  }

  focusCreateInput(): void {
    this.createNameInput()?.nativeElement.focus();
  }
}

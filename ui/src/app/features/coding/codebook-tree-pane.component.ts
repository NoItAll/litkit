import { Component, input, output } from '@angular/core';
import { FormsModule } from '@angular/forms';

@Component({
  selector: 'lk-codebook-tree-pane',
  standalone: true,
  imports: [FormsModule],
  template: `
    <section class="tree-pane" aria-label="Code hierarchy">
      <div class="row between mb-xs">
        <span class="pane-kicker">Hierarchy (up to 3 tiers · leaf-only coding)</span>
        <button type="button" class="sm" (click)="openAddRoot.emit()">+ Tier 1 Category</button>
      </div>

      <div class="tree-search-wrap mb-sm">
        <input
          type="search"
          class="tree-search"
          [ngModel]="codeSearch()"
          (ngModelChange)="codeSearchChange.emit($event)"
          name="codeSearch"
          placeholder="Filter codes by name…"
          aria-label="Filter codes by name"
        />
      </div>

      @if (addingRoot()) {
        <form class="card stack sub-form mb-sm" (ngSubmit)="submitRoot()">
          <strong class="small-h">New Tier 1 Category</strong>
          <input
            type="text"
            [ngModel]="rootName()"
            (ngModelChange)="rootNameChange.emit($event)"
            name="rootName"
            placeholder="Category name…"
            required
          />
          <input
            type="text"
            [ngModel]="rootDef()"
            (ngModelChange)="rootDefChange.emit($event)"
            name="rootDef"
            placeholder="Coding rule / definition (optional)"
          />
          <div class="row between">
            <button type="button" class="ghost sm" (click)="cancelRoot()">Cancel</button>
            <button type="submit" class="primary sm" [disabled]="!rootName().trim() || mutating()">Add</button>
          </div>
        </form>
      }

      @if (totalNodeCount() === 0) {
        <div class="empty">
          No codes yet. Add a Tier 1 Category above or run <span class="mono">/code</span> in <strong>Hybrid</strong> mode.
        </div>
      } @else if (filteredNodes().length === 0) {
        <div class="empty">
          No matching codes.
          <button type="button" class="sm ml-xs" (click)="codeSearchChange.emit('')">Clear filter</button>
        </div>
      } @else {
        <div class="node-tree" role="tree">
          @for (n of filteredNodes(); track String(n['id'])) {
            @let nid = String(n['id']);
            @let depth = Number(n['depth'] || 1);
            <button
              type="button"
              role="treeitem"
              [attr.aria-selected]="selectedNodeId() === nid"
              [attr.aria-level]="depth"
              [title]="String(n['path'] || n['name'])"
              [class]="'tree-row depth-' + depth + (selectedNodeId() === nid ? ' selected' : '') + (n['is_leaf'] ? ' is-leaf' : ' is-group')"
              (click)="selectNode.emit(nid)"
            >
              <div class="row grow min-w-0 tree-row-left">
                <span class="tier-tag mono">T{{ depth }}</span>
                <span class="node-name" [title]="String(n['path'] || n['name'])">{{ n['name'] }}</span>
                @if (n['is_leaf']) {
                  <span class="leaf-dot" title="Leaf code (quotes attach here)">●</span>
                }
                @if (n['owner'] === 'agent') {
                  <span class="ai-tag" [title]="'AI-proposed (' + (n['check_state'] || 'unchecked') + ')'">
                    {{ n['check_state'] === 'rejected' ? '✗ AI' : '○ AI' }}
                  </span>
                }
              </div>
              <div class="row nowrap tree-row-right">
                @if (Number(n['pending_count'] || 0) > 0) {
                  <span class="pending-pill sm-pill" title="Unchecked AI passages">○ {{ n['pending_count'] }}</span>
                }
                <span class="count-badge mono">{{ n['total_count'] ?? 0 }}</span>
              </div>
            </button>
          }
        </div>
      }
    </section>
  `,
  styles: [`
    :host { display: flex; flex-direction: column; min-height: 0; overflow: hidden; }
    .tree-pane {
      flex: 1 1 auto;
      min-height: 0;
      border-right: 1px solid var(--border);
      padding: 0.85rem 0.9rem;
      overflow-y: auto;
    }
    .tree-search-wrap { display: flex; }
    .tree-search { width: 100%; min-height: 28px; font-size: 0.82rem; }
    .pane-kicker {
      font-size: 0.76rem;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--muted);
    }
    .sub-form { padding: 0.7rem; gap: 0.5rem; }
    .small-h { font-size: 0.84rem; }
    .node-tree { display: flex; flex-direction: column; gap: 3px; }
    .tree-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: nowrap;
      gap: 0.45rem;
      width: 100%;
      text-align: left;
      padding: 0.42rem 0.55rem;
      border: 1px solid transparent;
      border-radius: var(--radius-sm);
      background: transparent;
      color: var(--text);
      font-size: 0.86rem;
    }
    .tree-row .tree-row-left { flex-wrap: nowrap; min-width: 0; overflow: hidden; }
    .tree-row .tree-row-right { flex-wrap: nowrap; flex: 0 0 auto; }
    .tree-row:hover { background: var(--surface-2); }
    .tree-row.selected { background: var(--accent-soft); border-color: var(--accent); }
    .tree-row.is-group { font-weight: 600; }
    .tree-row.depth-1 { padding-left: 0.55rem; }
    .tree-row.depth-2 { padding-left: 1.45rem; }
    .tree-row.depth-3 { padding-left: 2.35rem; }
    .tier-tag {
      font-size: 0.68rem;
      padding: 0.04rem 0.3rem;
      border-radius: 4px;
      background: var(--surface-2);
      color: var(--muted);
      flex: 0 0 auto;
    }
    .node-name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      min-width: 0;
      flex: 0 1 auto;
    }
    .leaf-dot { color: var(--accent); font-size: 0.55rem; flex: 0 0 auto; }
    .ai-tag {
      font-size: 0.68rem;
      padding: 0.04rem 0.32rem;
      border-radius: 4px;
      background: var(--warn-bg);
      color: var(--warn-fg);
      flex: 0 0 auto;
    }
    .pending-pill {
      font-family: var(--font-mono);
      font-size: 0.68rem;
      padding: 0.05rem 0.35rem;
      border-radius: 999px;
      background: var(--warn-bg);
      color: var(--warn-fg);
      flex: 0 0 auto;
    }
    .count-badge { font-size: 0.76rem; color: var(--muted); min-width: 1.4rem; text-align: right; }
    .min-w-0 { min-width: 0; }
  `],
})
export class CodebookTreePaneComponent {
  readonly String = String;
  readonly Number = Number;

  readonly totalNodeCount = input<number>(0);
  readonly filteredNodes = input<Record<string, unknown>[]>([]);
  readonly selectedNodeId = input<string>('');
  readonly codeSearch = input<string>('');
  readonly addingRoot = input<boolean>(false);
  readonly rootName = input<string>('');
  readonly rootDef = input<string>('');
  readonly mutating = input<boolean>(false);

  readonly codeSearchChange = output<string>();
  readonly selectNode = output<string>();
  readonly openAddRoot = output<void>();
  readonly cancelAddRoot = output<void>();
  readonly rootNameChange = output<string>();
  readonly rootDefChange = output<string>();
  readonly addRootNode = output<{ name: string; definition: string }>();

  submitRoot(): void {
    const name = this.rootName().trim();
    if (!name) return;
    this.addRootNode.emit({ name, definition: this.rootDef().trim() });
  }

  cancelRoot(): void {
    this.cancelAddRoot.emit();
  }
}

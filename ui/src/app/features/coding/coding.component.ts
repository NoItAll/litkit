import { Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { map } from 'rxjs';
import { ApiService } from '../../core/api.service';
import { CiteModalService } from '../../core/cite-modal.service';
import { EventsService } from '../../core/events.service';
import { formatPageRef } from '../../core/page-labels';
import { ToastService } from '../../core/toast.service';
import { extractError } from '../../core/ui-utils';
import { WorkspaceStateService } from '../../core/workspace-state.service';
import { CheckBadgeComponent } from '../../shared/check-badge.component';
import { ExportMenuComponent } from '../../shared/export-menu.component';
import { ModelPickerComponent } from '../../shared/model-picker.component';
import { OwnerBadgeComponent } from '../../shared/owner-badge.component';

type CodingView = 'tree' | 'matrix';
type CodingMode = 'deductive' | 'style-guided' | 'hybrid';
type AssignFilter = 'active' | 'pending_ai' | 'human' | 'rejected' | 'all';

export const CODING_OFFLINE_AGENT_TOOLTIP = 'Agent server is offline — start it via bin/litkit-sbx serve';

const CODING_SSE_TABLES = new Set([
  'codebooks',
  'code_nodes',
  'code_assignments',
  'quotes',
  'sources',
  'studies',
  'collections',
  'source_collections',
]);

/** Return IDs of code nodes that are rejected or descend from any rejected code node. */
export function computeRejectedNodeIds(nodes: Record<string, unknown>[]): Set<string> {
  const byId = new Map<string, Record<string, unknown>>();
  for (const n of nodes) byId.set(String(n['id'] ?? ''), n);
  const rejected = new Set<string>();
  for (const n of nodes) {
    let cur: Record<string, unknown> | undefined = n;
    const seen = new Set<string>();
    while (cur) {
      const cid = String(cur['id'] ?? '');
      if (!cid || seen.has(cid)) break;
      seen.add(cid);
      if (String(cur['check_state'] ?? '') === 'rejected') {
        rejected.add(String(n['id'] ?? ''));
        break;
      }
      const pid: string = cur['parent_id'] ? String(cur['parent_id']) : '';
      cur = pid ? byId.get(pid) : undefined;
    }
  }
  return rejected;
}

/** Compute exact count of descendant codes and coded passages removed when dropping a code (U6-7). */
export function computeCodeDeleteImpact(
  nodes: Record<string, unknown>[],
  assignments: Record<string, unknown>[],
  nodeId: string,
): { descendantCount: number; passageCount: number } {
  const affectedIds = new Set<string>([nodeId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const n of nodes) {
      const pid = n['parent_id'] ? String(n['parent_id']) : '';
      const cid = String(n['id'] ?? '');
      if (pid && affectedIds.has(pid) && cid && !affectedIds.has(cid)) {
        affectedIds.add(cid);
        changed = true;
      }
    }
  }
  const passageCount = assignments.filter((a) => affectedIds.has(String(a['code_id'] ?? ''))).length;
  return {
    descendantCount: Math.max(0, affectedIds.size - 1),
    passageCount,
  };
}

/** Extract the first numeric line number from an assignment's lines array or locator string (U6-21, U6-22). */
export function extractFirstLineNumber(a: Record<string, unknown>): number | null {
  if (Array.isArray(a['lines']) && a['lines'].length > 0) {
    const first = Number(a['lines'][0]);
    if (Number.isFinite(first) && first > 0) return Math.floor(first);
  }
  const loc = String(a['locator'] ?? '');
  const m = loc.match(/(?:^|\b)(?:l\.?|line)\s*(\d+)/i);
  if (m) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
  }
  return null;
}

/** Sort coded passages numerically by source, page, and line number instead of string sort (U6-21). */
export function compareAssignmentsByLocator(a: Record<string, unknown>, b: Record<string, unknown>): number {
  const sa = String(a['source_slug'] ?? a['source_id'] ?? '');
  const sb = String(b['source_slug'] ?? b['source_id'] ?? '');
  const sc = sa.localeCompare(sb, undefined, { numeric: true, sensitivity: 'base' });
  if (sc !== 0) return sc;

  const pa = Number(a['page'] ?? 0) || 0;
  const pb = Number(b['page'] ?? 0) || 0;
  if (pa !== pb) return pa - pb;

  const la = extractFirstLineNumber(a);
  const lb = extractFirstLineNumber(b);
  if (la !== lb) {
    if (la === null) return 1;
    if (lb === null) return -1;
    return la - lb;
  }

  const aEnd = Array.isArray(a['lines']) && a['lines'].length > 1 ? Number(a['lines'][a['lines'].length - 1]) || 0 : 0;
  const bEnd = Array.isArray(b['lines']) && b['lines'].length > 1 ? Number(b['lines'][b['lines'].length - 1]) || 0 : 0;
  if (aEnd !== bEnd) return aEnd - bEnd;

  return String(a['created_at'] ?? '').localeCompare(String(b['created_at'] ?? ''));
}

/** Build Reader query params (page, line, quote) for a coded passage jump (U6-22). */
export function buildPassageReaderParams(a: Record<string, unknown>): Record<string, string | number> {
  const params: Record<string, string | number> = {};
  const page = Number(a['page']);
  if (Number.isFinite(page) && page > 0) {
    params['page'] = Math.floor(page);
  }
  const line = extractFirstLineNumber(a);
  if (line !== null) {
    params['line'] = line;
  }
  const quote = String(a['quote_text'] ?? '').trim();
  if (quote) {
    params['quote'] = quote.slice(0, 240);
  }
  return params;
}

/** Filter codebook tree nodes by name/path/definition, keeping ancestors of matching codes (U6-28). */
export function filterCodeTreeNodes(nodes: Record<string, unknown>[], query: string): Record<string, unknown>[] {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return nodes;

  const byId = new Map<string, Record<string, unknown>>();
  for (const n of nodes) byId.set(String(n['id']), n);

  const visibleIds = new Set<string>();
  for (const n of nodes) {
    const hay = `${n['name'] ?? ''} ${n['path'] ?? ''} ${n['definition'] ?? ''}`.toLowerCase();
    if (tokens.every((t) => hay.includes(t))) {
      let cur: Record<string, unknown> | undefined = n;
      const seen = new Set<string>();
      while (cur) {
        const cid = String(cur['id']);
        if (seen.has(cid)) break;
        seen.add(cid);
        visibleIds.add(cid);
        const pid: string = cur['parent_id'] ? String(cur['parent_id']) : '';
        cur = pid ? byId.get(pid) : undefined;
      }
    }
  }
  return nodes.filter((n) => visibleIds.has(String(n['id'])));
}

/** Match a coded passage against search text, speaker, study, and source filters (U6-28). */
export function matchesPassageFilters(
  a: Record<string, unknown>,
  opts: {
    search: string;
    speaker: string;
    study: string;
    sourceId: string;
    studyNameOfSource: (sourceId: string) => string;
  },
): boolean {
  if (opts.sourceId && String(a['source_id'] ?? '') !== opts.sourceId) return false;
  if (opts.speaker && String(a['speaker'] ?? '') !== opts.speaker) return false;

  const studyName = String(a['study_name'] ?? a['study'] ?? '') || opts.studyNameOfSource(String(a['source_id'] ?? ''));
  if (opts.study && studyName !== opts.study) return false;

  const tokens = opts.search
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return true;

  const hay = [
    a['quote_text'],
    a['note'],
    a['check_note'],
    a['speaker'],
    a['source_slug'],
    a['source_title'],
    a['code_name'],
    studyName,
  ]
    .map((v) => String(v ?? ''))
    .join(' ')
    .toLowerCase();
  return tokens.every((t) => hay.includes(t));
}

/** Escape a single CSV cell with formula-injection neutralization and RFC 4180 quoting (U6-31). */
export function csvEscapeCell(val: unknown, isNumeric = false): string {
  if (val === null || val === undefined) return '';
  let s = String(val);
  if (!isNumeric && (/^[=+\-@|\t\r\n]/.test(s) || /^[=+\-@|\t\r\n]/.test(s.trimStart()))) {
    s = `'${s}`;
  }
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

/** Generate formula-safe RFC 4180 CSV for the Coding matrix (U6-31). */
export function buildCodingMatrixCsv(
  sources: Record<string, unknown>[],
  rows: Record<string, unknown>[],
): string {
  const header = [
    'Code',
    'Tier',
    'Path',
    'Total',
    ...sources.map((s) => String(s['slug'] || s['title'] || s['id'] || '')),
  ].map((h) => csvEscapeCell(h, false));

  const lines = [header.join(',')];
  for (const r of rows) {
    const counts = (r['counts'] as Record<string, number> | undefined) ?? {};
    const cells = [
      csvEscapeCell(r['name'] ?? '', false),
      csvEscapeCell(`T${Number(r['depth'] || 1)}`, false),
      csvEscapeCell(r['path'] || r['name'] || '', false),
      csvEscapeCell(Number(r['total_count'] ?? 0), true),
      ...sources.map((s) => csvEscapeCell(Number(counts[String(s['id'])] ?? 0), true)),
    ];
    lines.push(cells.join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

@Component({
  selector: 'lk-coding',
  standalone: true,
  imports: [FormsModule, OwnerBadgeComponent, CheckBadgeComponent, ExportMenuComponent, ModelPickerComponent],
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
              <span class="field-lbl">Codebook title</span>
              <input
                type="text"
                [(ngModel)]="newCbTitle"
                name="cbTitle"
                placeholder="e.g. Shift-work interviews"
                required
              />
            </label>
            <label class="field">
              <span class="field-lbl">Description (optional)</span>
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
                  @if (Number(cb['pending_ai_count'] || 0) > 0) {
                    <span class="pending-pill" title="Pending AI codings to review">○ {{ cb['pending_ai_count'] }}</span>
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
                  <span class="field-lbl">Codebook title</span>
                  <input type="text" [(ngModel)]="editCbTitle" name="editCbTitle" required />
                </label>
                <label class="field">
                  <span class="field-lbl">Description (optional)</span>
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

            <!-- AI Coding Bar (/code) -->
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
              <!-- LEFT: 3-TIER CODE TREE -->
              <section class="tree-pane" aria-label="Code hierarchy">
                <div class="row between mb-xs">
                  <span class="pane-kicker">Hierarchy (up to 3 tiers · leaf-only coding)</span>
                  <button type="button" class="sm" (click)="openAddNode(null)">+ Tier 1 Category</button>
                </div>

                <div class="tree-search-wrap mb-sm">
                  <input
                    type="search"
                    class="tree-search"
                    [ngModel]="codeSearch()"
                    (ngModelChange)="codeSearch.set($event)"
                    name="codeSearch"
                    placeholder="Filter codes by name…"
                    aria-label="Filter codes by name"
                  />
                </div>

                @if (addingUnderParent() === '__ROOT__') {
                  <form class="card stack sub-form mb-sm" (ngSubmit)="submitAddNode(String(cb['id']), null)">
                    <strong class="small-h">New Tier 1 Category</strong>
                    <input type="text" [(ngModel)]="addNodeName" name="rootName" placeholder="Category name…" required />
                    <input type="text" [(ngModel)]="addNodeDef" name="rootDef" placeholder="Coding rule / definition (optional)" />
                    <div class="row between">
                      <button type="button" class="ghost sm" (click)="cancelAddNode()">Cancel</button>
                      <button type="submit" class="primary sm" [disabled]="!addNodeName.trim() || mutating()">Add</button>
                    </div>
                  </form>
                }

                @if (cbNodes(cb).length === 0) {
                  <div class="empty">
                    No codes yet. Add a Tier 1 Category above or run <span class="mono">/code</span> in <strong>Hybrid</strong> mode.
                  </div>
                } @else if (filteredTreeNodes().length === 0) {
                  <div class="empty">
                    No matching codes.
                    <button type="button" class="sm ml-xs" (click)="codeSearch.set('')">Clear filter</button>
                  </div>
                } @else {
                  <div class="node-tree" role="tree">
                    @for (n of filteredTreeNodes(); track String(n['id'])) {
                      @let nid = String(n['id']);
                      @let depth = Number(n['depth'] || 1);
                      <button
                        type="button"
                        role="treeitem"
                        [attr.aria-selected]="selectedNodeId() === nid"
                        [attr.aria-level]="depth"
                        [title]="String(n['path'] || n['name'])"
                        [class]="'tree-row depth-' + depth + (selectedNodeId() === nid ? ' selected' : '') + (n['is_leaf'] ? ' is-leaf' : ' is-group')"
                        (click)="selectNode(nid)"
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

              <!-- RIGHT: CODE INSPECTOR & PASSAGES -->
              <section class="inspector-pane" aria-label="Code details and coded passages">
                @if (selectedNode(); as node) {
                  @let nid = String(node['id']);
                  @let depth = Number(node['depth'] || 1);
                  <div class="card inspector-head">
                    <div class="row between wrap mb-xs">
                      <div class="row wrap">
                        <span class="tier-tag mono">Tier {{ depth }}</span>
                        <span class="chip">{{ node['is_leaf'] ? 'Leaf code' : 'Group (rolled up)' }}</span>
                        <lk-owner-badge
                          [owner]="String(node['owner'] || 'human')"
                          [originActor]="node['origin_actor'] ? String(node['origin_actor']) : null"
                          [originModel]="node['origin_model'] ? String(node['origin_model']) : null"
                          [approvedAt]="node['approved_at'] ? String(node['approved_at']) : null"
                        />
                        <lk-check-badge [state]="String(node['check_state'] || 'unchecked')" />
                      </div>
                      <div class="row wrap">
                        @if (node['owner'] !== 'human') {
                          <button type="button" class="primary sm" [disabled]="mutating()" (click)="checkNode(String(cb['id']), nid, 'accept')">✓ Approve code</button>
                        }
                        @if (node['check_state'] !== 'rejected' && node['owner'] !== 'human') {
                          <button type="button" class="ghost sm" [disabled]="mutating()" (click)="checkNode(String(cb['id']), nid, 'reject')">✗ Reject</button>
                        }
                        @if (depth < 3) {
                          <button type="button" class="sm" (click)="openAddNode(nid)">+ Tier {{ depth + 1 }} child</button>
                        }
                        <button type="button" class="sm" (click)="startEditNode(node)">Edit</button>
                        @if (node['is_leaf'] && otherLeafNodes(cb, nid).length > 0) {
                          <button type="button" class="sm" (click)="toggleMerge()">Merge…</button>
                        }
                        @if (confirmDeleteNodeId() !== nid) {
                          <button type="button" class="ghost sm danger-text" (click)="confirmDeleteNodeId.set(nid)">Delete</button>
                        }
                      </div>
                    </div>

                    @if (confirmDeleteNodeId() === nid) {
                      @let impact = nodeDeleteImpact(cb, nid);
                      <div class="delete-confirm-box row between wrap mb-xs" role="alert">
                        <span>
                          @if (impact.descendantCount > 0) {
                            Delete <strong>“{{ node['name'] }}”</strong> with
                            <strong>{{ impact.descendantCount }}</strong> descendant code(s) and
                            <strong>{{ impact.passageCount }}</strong> coded passage(s)?
                          } @else {
                            Delete <strong>“{{ node['name'] }}”</strong> and
                            <strong>{{ impact.passageCount }}</strong> coded passage(s)?
                          }
                          This cannot be undone.
                        </span>
                        <div class="row nowrap">
                          <button type="button" class="danger sm" [disabled]="mutating()" (click)="deleteNode(String(cb['id']), nid)">
                            Confirm delete
                          </button>
                          <button type="button" class="ghost sm" [disabled]="mutating()" (click)="confirmDeleteNodeId.set('')">
                            Cancel
                          </button>
                        </div>
                      </div>
                    }

                    <div class="breadcrumb muted">{{ node['path'] }}</div>
                    @if (node['definition']) {
                      <p class="node-def">{{ node['definition'] }}</p>
                    } @else {
                      <p class="muted small-note">No coding rule / definition set yet.</p>
                    }

                    @if (editingNodeId() === nid) {
                      <form class="sub-edit stack mt-sm" (ngSubmit)="saveEditNode(String(cb['id']), nid)">
                        <label class="field">
                          <span class="field-lbl">Name</span>
                          <input type="text" [(ngModel)]="editNodeName" name="enName" required />
                        </label>
                        <label class="field">
                          <span class="field-lbl">Definition / coding rule</span>
                          <textarea [(ngModel)]="editNodeDef" name="enDef" rows="2" placeholder="When to apply or exclude this code…"></textarea>
                        </label>
                        <label class="field">
                          <span class="field-lbl">Parent (max 3 tiers)</span>
                          <select [(ngModel)]="editNodeParent" name="enParent">
                            <option value="">— Tier 1 (Top-level category) —</option>
                            @for (p of validParentsFor(cb, nid); track String(p['id'])) {
                              <option [value]="String(p['id'])">T{{ p['depth'] }}: {{ p['path'] }}</option>
                            }
                          </select>
                        </label>
                        <div class="row between">
                          <button type="button" class="ghost sm" (click)="editingNodeId.set('')">Cancel</button>
                          <button type="submit" class="primary sm" [disabled]="!editNodeName.trim() || mutating()">Save</button>
                        </div>
                      </form>
                    }

                    @if (addingUnderParent() === nid) {
                      <form class="sub-edit stack mt-sm" (ngSubmit)="submitAddNode(String(cb['id']), nid)">
                        <strong class="small-h">Add Tier {{ depth + 1 }} child under “{{ node['name'] }}”</strong>
                        <input type="text" [(ngModel)]="addNodeName" name="childName" placeholder="Child code name…" required />
                        <input type="text" [(ngModel)]="addNodeDef" name="childDef" placeholder="Coding rule / definition (optional)" />
                        @if (Number(node['direct_count'] || 0) > 0) {
                          <label class="check-inline warn-note">
                            <input type="checkbox" [(ngModel)]="migrateParentQuotes" name="migQuotes" />
                            <span>
                              Move {{ node['direct_count'] }} coded passage(s) from “{{ node['name'] }}” into this new child (required for leaf-only coding)
                            </span>
                          </label>
                        }
                        <div class="row between">
                          <button type="button" class="ghost sm" (click)="cancelAddNode()">Cancel</button>
                          <button
                            type="submit"
                            class="primary sm"
                            [disabled]="!addNodeName.trim() || (Number(node['direct_count'] || 0) > 0 && !migrateParentQuotes) || mutating()"
                          >
                            Add child
                          </button>
                        </div>
                      </form>
                    }

                    @if (mergeOpen()) {
                      <form class="sub-edit row wrap mt-sm" (ngSubmit)="submitMerge(String(cb['id']), nid)">
                        <span class="field-lbl">
                          Merge {{ node['direct_count'] ?? 0 }} passage(s) from “{{ node['name'] }}” into target leaf and delete this code:
                        </span>
                        <select [(ngModel)]="mergeTargetId" name="mergeTgt" class="grow" required>
                          <option value="">Select target leaf code…</option>
                          @for (lf of otherLeafNodes(cb, nid); track String(lf['id'])) {
                            <option [value]="String(lf['id'])">{{ lf['path'] }}</option>
                          }
                        </select>
                        <button type="submit" class="primary sm" [disabled]="!mergeTargetId || mutating()">Merge</button>
                        <button type="button" class="ghost sm" (click)="cancelMerge()">Cancel</button>
                      </form>
                    }
                  </div>

                  <!-- PASSAGES HEADER & FILTERS (U6-28) -->
                  <div class="row between wrap pass-bar">
                    <div class="row wrap">
                      <span class="pane-kicker">
                        Passages ({{ visibleAssignments().length }})
                        @if (sourceFilterId()) {
                          · {{ sourceLabelById(sourceFilterId()) }}
                          <button type="button" class="link-btn sm-link" (click)="sourceFilterId.set('')">Clear</button>
                        }
                      </span>
                      <div class="row chip-row">
                        <button type="button" class="pill" [class.active]="assignFilter() === 'active'" (click)="assignFilter.set('active')">Active</button>
                        <button type="button" class="pill" [class.active]="assignFilter() === 'pending_ai'" (click)="assignFilter.set('pending_ai')">AI ○</button>
                        <button type="button" class="pill" [class.active]="assignFilter() === 'human'" (click)="assignFilter.set('human')">Human ✓</button>
                        <button type="button" class="pill" [class.active]="assignFilter() === 'rejected'" (click)="assignFilter.set('rejected')">Rejected ✗</button>
                      </div>
                    </div>

                    <div class="row wrap">
                      @if (pendingInVisible().length > 0) {
                        <button type="button" class="primary sm" [disabled]="mutating()" (click)="approveAllVisible(String(cb['id']))">
                          ✓ Approve all AI ({{ pendingInVisible().length }})
                        </button>
                      }
                      @if (activeQuoteIdsInVisible().length > 0) {
                        <button type="button" class="sm" (click)="synthOpen.set(!synthOpen())">
                          + Synthesize Finding
                        </button>
                      }
                    </div>
                  </div>

                  <div class="row wrap pass-filter-bar mb-sm">
                    <input
                      type="search"
                      class="pass-search grow"
                      [ngModel]="passageSearch()"
                      (ngModelChange)="passageSearch.set($event)"
                      name="passSearch"
                      placeholder="Search passages by text, speaker, source, or study…"
                      aria-label="Search passages"
                    />
                    @if (availablePassageSources().length > 0) {
                      <select
                        class="compact-sel"
                        [ngModel]="sourceFilterId()"
                        (ngModelChange)="sourceFilterId.set($event)"
                        name="srcFilterSel"
                        aria-label="Filter passages by source"
                      >
                        <option value="">All sources</option>
                        @for (s of availablePassageSources(); track s.id) {
                          <option [value]="s.id">{{ s.label }}</option>
                        }
                      </select>
                    }
                    @if (availablePassageStudies().length > 0) {
                      <select
                        class="compact-sel"
                        [ngModel]="studyFilter()"
                        (ngModelChange)="studyFilter.set($event)"
                        name="studyFilterSel"
                        aria-label="Filter passages by study"
                      >
                        <option value="">All studies</option>
                        @for (st of availablePassageStudies(); track st) {
                          <option [value]="st">{{ st }}</option>
                        }
                      </select>
                    }
                    @if (availablePassageSpeakers().length > 0) {
                      <select
                        class="compact-sel"
                        [ngModel]="speakerFilter()"
                        (ngModelChange)="speakerFilter.set($event)"
                        name="speakerFilterSel"
                        aria-label="Filter passages by speaker"
                      >
                        <option value="">All speakers</option>
                        @for (sp of availablePassageSpeakers(); track sp) {
                          <option [value]="sp">{{ sp }}</option>
                        }
                      </select>
                    }
                    @if (hasPassageFilters()) {
                      <button type="button" class="ghost sm" (click)="clearPassageFilters()">Clear filters</button>
                    }
                  </div>

                  @if (synthOpen()) {
                    <form class="card stack sub-form mb-sm" (ngSubmit)="createFindingFromCode(node)">
                      <strong class="small-h">Synthesize Finding from {{ activeQuoteIdsInVisible().length }} coded passage(s)</strong>
                      <textarea
                        [(ngModel)]="synthStatement"
                        name="synthStmt"
                        rows="2"
                        placeholder="e.g. 4 of 6 participants reported disrupted sleep following night shifts…"
                        required
                      ></textarea>
                      <div class="row between">
                        <button type="button" class="ghost sm" (click)="synthOpen.set(false)">Cancel</button>
                        <button type="submit" class="primary sm" [disabled]="!synthStatement.trim() || mutating()">Create Finding</button>
                      </div>
                    </form>
                  }

                  @if (visibleAssignments().length === 0) {
                    <div class="empty">
                      @if (hasPassageFilters()) {
                        No coded passages match the active filter.
                        <button type="button" class="sm ml-xs" (click)="clearPassageFilters()">Clear filters</button>
                      } @else if (node['is_leaf']) {
                        No coded passages match this filter. Open a transcript or paper in <strong>Sources</strong> and select text → <strong>+ Code</strong>, or run <span class="mono">/code</span>.
                      } @else {
                        No passages under this group's descendant leaf codes yet.
                      }
                    </div>
                  } @else {
                    <div class="pass-list">
                      @for (a of visibleAssignments(); track String(a['code_id']) + ':' + String(a['quote_id'])) {
                        @let key = String(a['code_id']) + ':' + String(a['quote_id']);
                        <article class="card pass-card">
                          <div class="row between wrap mb-xs">
                            <div class="row wrap">
                              <button
                                type="button"
                                class="link-btn mono"
                                (click)="openPassageInReader(a)"
                              >
                                {{ a['source_slug'] }}
                              </button>
                              <span class="mono muted">{{ formatLocator(a) }}</span>
                              @if (a['speaker']) {
                                <span class="chip">{{ a['speaker'] }}</span>
                              }
                              @if (!node['is_leaf']) {
                                <span class="chip leaf-chip">{{ a['code_name'] }}</span>
                              }
                            </div>
                            <div class="row">
                              <lk-owner-badge
                                [owner]="String(a['owner'] || 'agent')"
                                [originActor]="a['origin_actor'] ? String(a['origin_actor']) : null"
                                [originModel]="a['origin_model'] ? String(a['origin_model']) : null"
                                [approvedAt]="a['approved_at'] ? String(a['approved_at']) : null"
                              />
                              <lk-check-badge [state]="String(a['check_state'] || 'unchecked')" />
                            </div>
                          </div>

                          <p class="pass-quote prose">“{{ a['quote_text'] }}”</p>
                          @if (a['note']) {
                            <div class="pass-memo muted">Memo: {{ a['note'] }}</div>
                          }
                          @if (a['check_note']) {
                            <div class="pass-memo reject-note">Note: {{ a['check_note'] }}</div>
                          }

                          @if (rejectingKey() === key) {
                            <form class="row mt-xs" (ngSubmit)="confirmRejectAssignment(String(cb['id']), String(a['code_id']), String(a['quote_id']))">
                              <input
                                type="text"
                                [(ngModel)]="rejectReason"
                                name="rejReason"
                                class="grow"
                                placeholder="Why reject? (guides future AI /code runs)…"
                              />
                              <button type="submit" class="danger sm" [disabled]="mutating()">Reject</button>
                              <button type="button" class="ghost sm" [disabled]="mutating()" (click)="rejectingKey.set('')">Cancel</button>
                            </form>
                          } @else {
                            <div class="row between wrap pass-actions">
                              <div class="row wrap">
                                @if (a['owner'] !== 'human' || a['check_state'] !== 'checked') {
                                  <button
                                    type="button"
                                    class="primary sm"
                                    [disabled]="mutating()"
                                    (click)="checkSingleAssignment(String(cb['id']), String(a['code_id']), String(a['quote_id']), 'accept')"
                                  >
                                    ✓ Approve
                                  </button>
                                }
                                @if (a['check_state'] !== 'rejected') {
                                  <button type="button" class="ghost sm" [disabled]="mutating()" (click)="startRejectAssignment(key)">✗ Reject</button>
                                }
                                <button type="button" class="ghost sm" (click)="cite.openQuote(String(a['quote_id']))">Inspect quote</button>
                              </div>

                              <div class="row">
                                @if (otherLeafNodes(cb, String(a['code_id'])).length > 0) {
                                  <select
                                    class="compact-sel"
                                    [value]="''"
                                    [disabled]="mutating()"
                                    aria-label="Move passage to another leaf code"
                                    (change)="moveAssignmentTo(String(cb['id']), String(a['code_id']), String(a['quote_id']), $any($event.target))"
                                  >
                                    <option value="">Move to leaf…</option>
                                    @for (lf of otherLeafNodes(cb, String(a['code_id'])); track String(lf['id'])) {
                                      <option [value]="String(lf['id'])">{{ lf['path'] }}</option>
                                    }
                                  </select>
                                }
                                @if (confirmUnassignKey() === key) {
                                  <button
                                    type="button"
                                    class="danger sm"
                                    [disabled]="mutating()"
                                    (click)="unassign(String(cb['id']), String(a['code_id']), String(a['quote_id']))"
                                  >
                                    Confirm unassign
                                  </button>
                                  <button type="button" class="ghost sm" [disabled]="mutating()" (click)="confirmUnassignKey.set('')">Cancel</button>
                                } @else {
                                  <button
                                    type="button"
                                    class="ghost sm danger-text"
                                    [disabled]="mutating()"
                                    (click)="confirmUnassignKey.set(key)"
                                  >
                                    Unassign
                                  </button>
                                }
                              </div>
                            </div>
                          }
                        </article>
                      }
                    </div>
                  }
                } @else {
                  <div class="empty">Select a code from the hierarchy to inspect its definition and coded passages.</div>
                }
              </section>
            </div>
          } @else {
            <!-- MATRIX VIEW: CODES x SOURCES (U6-6, U6-31) -->
            <section class="matrix-pane">
              @if (matrixSources(cb).length === 0 || matrixRows(cb).length === 0) {
                <div class="empty">No coded passages yet. Code passages in the Reader or run <span class="mono">/code</span> to populate the coding matrix.</div>
              } @else {
                <div class="row between mb-xs matrix-toolbar">
                  <span class="muted sub-meta">
                    {{ matrixRows(cb).length }} codes × {{ matrixSources(cb).length }} sources
                  </span>
                  <button type="button" class="sm" (click)="exportMatrixCsv(cb)">
                    Export CSV
                  </button>
                </div>
                <div class="table-wrap matrix-scroll">
                  <table class="matrix-table">
                    <thead>
                      <tr>
                        <th class="mat-code-col">Code (Tier)</th>
                        <th class="num-col">Total</th>
                        @for (s of matrixSources(cb); track String(s['id'])) {
                          <th class="num-col" [title]="String(s['title'])">
                            <button type="button" class="link-btn mono" (click)="openSourceInReader(String(s['slug']))">
                              {{ s['slug'] }}
                            </button>
                          </th>
                        }
                      </tr>
                    </thead>
                    <tbody>
                      @for (r of matrixRows(cb); track String(r['code_id'])) {
                        @let depth = Number(r['depth'] || 1);
                        <tr [class]="r['is_leaf'] ? 'mat-leaf' : 'mat-group'">
                          <td [class]="'mat-name depth-pad-' + depth">
                            <button type="button" class="link-btn" (click)="jumpFromMatrix(String(r['code_id']), '')">
                              <span class="tier-tag mono">T{{ depth }}</span>
                              <span>{{ r['name'] }}</span>
                            </button>
                          </td>
                          <td class="num-col mono"><strong>{{ r['total_count'] }}</strong></td>
                          @for (s of matrixSources(cb); track String(s['id'])) {
                            @let cnt = matrixCellCount(r, String(s['id']));
                            <td class="num-col mono">
                              @if (cnt > 0) {
                                <button
                                  type="button"
                                  class="cell-btn"
                                  (click)="jumpFromMatrix(String(r['code_id']), String(s['id']))"
                                >
                                  {{ cnt }}
                                </button>
                              } @else {
                                <span class="muted">·</span>
                              }
                            </td>
                          }
                        </tr>
                      }
                    </tbody>
                  </table>
                </div>
              }
            </section>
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
    .sm-pill { font-size: 0.68rem; }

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
    .tree-pane {
      border-right: 1px solid var(--border);
      padding: 0.85rem 0.9rem;
      overflow-y: auto;
    }
    .tree-search-wrap { display: flex; }
    .tree-search { width: 100%; min-height: 28px; font-size: 0.82rem; }
    .inspector-pane {
      padding: 0.85rem 1.15rem;
      overflow-y: auto;
    }
    .pane-kicker {
      font-size: 0.76rem;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--muted);
    }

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
    .count-badge { font-size: 0.76rem; color: var(--muted); min-width: 1.4rem; text-align: right; }

    .inspector-head { margin-bottom: 0.85rem; }
    .breadcrumb { font-size: 0.92rem; font-weight: 600; color: var(--text); margin-bottom: 0.25rem; }
    .node-def { margin: 0.2rem 0 0; font-size: 0.86rem; line-height: 1.45; }
    .small-note { font-size: 0.8rem; margin: 0.2rem 0 0; }
    .small-h { font-size: 0.84rem; }
    .sub-edit { padding-top: 0.65rem; border-top: 1px solid var(--border); }
    .warn-note { font-size: 0.8rem; color: var(--warn-fg); background: var(--warn-bg); padding: 0.4rem 0.55rem; border-radius: var(--radius-sm); }

    .pass-bar { margin-bottom: 0.5rem; gap: 0.5rem; }
    .pass-filter-bar { gap: 0.45rem; }
    .pass-search { min-width: 180px; min-height: 28px; font-size: 0.82rem; }
    .chip-row { gap: 4px; }
    .pass-list { display: flex; flex-direction: column; gap: 0.55rem; }
    .pass-card { padding: 0.7rem 0.85rem; }
    .pass-quote { margin: 0.25rem 0 0.35rem; font-size: 0.9rem; line-height: 1.5; }
    .pass-memo { font-size: 0.8rem; margin-bottom: 0.3rem; }
    .reject-note { color: var(--danger-fg); }
    .pass-actions { margin-top: 0.4rem; padding-top: 0.4rem; border-top: 1px solid var(--border); gap: 0.4rem; }
    .compact-sel { max-width: 185px; font-size: 0.78rem; }
    .leaf-chip { background: var(--accent-soft); color: var(--accent); }

    .matrix-pane {
      flex: 1 1 auto;
      min-height: 0;
      display: flex;
      flex-direction: column;
      overflow: hidden;
      padding: 0.85rem 1.25rem;
    }
    .matrix-toolbar { flex: 0 0 auto; }
    .matrix-scroll {
      flex: 1 1 auto;
      min-height: 0;
      max-height: 100%;
      overflow: auto;
    }
    .matrix-table {
      border-collapse: separate;
      border-spacing: 0;
    }
    .matrix-table th, .matrix-table td {
      white-space: nowrap;
      border-bottom: 1px solid var(--border);
      border-right: 1px solid var(--border);
    }
    .matrix-table thead th {
      position: sticky;
      top: 0;
      z-index: 3;
      background: var(--surface-2);
    }
    .matrix-table .mat-code-col,
    .matrix-table .mat-name {
      position: sticky;
      left: 0;
      z-index: 2;
      background: var(--surface);
      min-width: 240px;
      border-right: 1px solid var(--border-strong);
    }
    .matrix-table thead th.mat-code-col {
      top: 0;
      left: 0;
      z-index: 4;
      background: var(--surface-2);
    }
    .num-col { text-align: center; min-width: 68px; }
    .mat-group td { background: var(--surface-2); font-weight: 600; }
    .mat-group td.mat-name { background: var(--surface-2); }
    .depth-pad-1 { padding-left: 0.6rem; }
    .depth-pad-2 { padding-left: 1.6rem; }
    .depth-pad-3 { padding-left: 2.6rem; }
    .cell-btn {
      min-width: 28px;
      padding: 0.12rem 0.45rem;
      border-radius: 999px;
      border: 1px solid var(--accent);
      background: var(--accent-soft);
      color: var(--accent);
      font-family: var(--font-mono);
      font-size: 0.78rem;
      font-weight: 600;
    }

    .empty-center { max-width: 480px; margin: 4rem auto; text-align: center; padding: 1.5rem; }
    .sub-form { padding: 0.7rem; gap: 0.5rem; }
    .field { display: flex; flex-direction: column; gap: 0.25rem; }
    .field-lbl { font-size: 0.76rem; font-weight: 600; color: var(--muted); }
    .sub-meta { font-size: 0.74rem; }
    .min-w-0 { min-width: 0; }
    .wrap { flex-wrap: wrap; }
    .nowrap { white-space: nowrap; flex-wrap: nowrap; }
    .mb-sm { margin-bottom: 0.65rem; }
    .mt-sm { margin-top: 0.65rem; }
    .mt-xs { margin-top: 0.4rem; }
    .sm-link { font-size: 0.76rem; margin-left: 0.35rem; }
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
  addNodeName = '';
  addNodeDef = '';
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

  readonly rejectedNodeIds = computed(() => {
    const cb = this.activeCodebook();
    return cb ? computeRejectedNodeIds(this.cbNodes(cb)) : new Set<string>();
  });

  /** All assignments under the selected node (and descendants) before passage-level search/speaker/study/source filters. */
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
      if (filt === 'active' && isRejected) return false;
      if (filt === 'pending_ai' && (isRejected || !(own === 'agent' && st === 'unchecked'))) return false;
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
        String(a['owner']) === 'agent' &&
        String(a['check_state']) === 'unchecked',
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
          untracked(() => void this.loadCodebookDetail(String(list[0]['slug'])));
        }
      }
    });
    effect(() => {
      const rev = this.events.revision();
      if (rev <= 0) return;
      untracked(() => {
        const tables = this.events.lastTables();
        if (tables.length > 0 && !tables.some((t) => CODING_SSE_TABLES.has(t))) return;
        void this.loadAll();
        const active = this.activeCodebook();
        if (active) void this.loadCodebookDetail(String(active['slug']));
      });
    });
    // Restore view & selected code from URL query params when on /coding/:slug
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

  private async loadAll(): Promise<void> {
    const [cbs, srcs, sts, cols] = await Promise.all([
      this.api.client.GET('/api/codebooks'),
      this.api.client.GET('/api/sources', { params: { query: { include_manuscripts: false } } }),
      this.api.client.GET('/api/studies'),
      this.api.client.GET('/api/collections'),
    ]);
    if (cbs.data) {
      const list = cbs.data as Record<string, unknown>[];
      this.codebooks.set(list);
    }
    if (srcs.data) this.sources.set(srcs.data as Record<string, unknown>[]);
    if (sts.data) this.studies.set(sts.data as Record<string, unknown>[]);
    if (cols.data) this.collections.set(cols.data as Record<string, unknown>[]);
  }

  async loadCodebookDetail(ref: string): Promise<void> {
    const seq = ++this.detailLoadSeq;
    const cur = this.activeCodebook();
    if (cur && String(cur['slug']) !== ref && String(cur['id']) !== ref) {
      this.activeCodebook.set(null);
      this.selectedNodeId.set('');
      this.confirmDeleteCb.set(false);
    }
    const res = await this.api.client.GET('/api/codebooks/{ref}', {
      params: { path: { ref } },
    });
    if (seq !== this.detailLoadSeq) return;
    if (res.error || !res.data) {
      this.activeCodebook.set(null);
      this.selectedNodeId.set('');
      this.toast.show(extractError(res.error, 'Could not load codebook'), 'error');
      return;
    }
    const cb = res.data as Record<string, unknown>;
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
    this.addingUnderParent.set(null);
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
    this.addingUnderParent.set(null);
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
    this.creatingCb.set(true);
    try {
      const res = await this.api.client.POST('/api/codebooks', {
        body: { title, description: this.newCbDesc.trim() },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not create codebook'), 'error');
        return;
      }
      const created = res.data as Record<string, unknown>;
      this.newCbTitle = '';
      this.newCbDesc = '';
      this.createOpen.set(false);
      await this.loadAll();
      this.toast.show(`Created codebook "${title}"`, 'success');
      void this.router.navigate(['/coding', String(created['slug'])]);
    } finally {
      this.creatingCb.set(false);
    }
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
    this.savingCb.set(true);
    try {
      const res = await this.api.client.PATCH('/api/codebooks/{ref}', {
        params: { path: { ref: cbId } },
        body: { title, description: this.editCbDesc.trim() },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not update codebook'), 'error');
        return;
      }
      this.editingCb.set(false);
      await Promise.all([this.loadCodebookDetail(cbId), this.loadAll()]);
      this.toast.show('Codebook updated', 'success');
    } finally {
      this.savingCb.set(false);
    }
  }

  async deleteCodebook(id: string): Promise<void> {
    if (this.mutating()) return;
    this.mutating.set(true);
    try {
      const res = await this.api.client.DELETE('/api/codebooks/{ref}', { params: { path: { ref: id } } });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not delete codebook'), 'error');
        return;
      }
      ++this.detailLoadSeq;
      this.activeCodebook.set(null);
      this.editingCb.set(false);
      this.confirmDeleteCb.set(false);
      await this.loadAll();
      void this.router.navigate(['/coding']);
      this.toast.show('Codebook deleted', 'info');
    } finally {
      this.mutating.set(false);
    }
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

  async submitAddNode(cbId: string, parentId: string | null): Promise<void> {
    const name = this.addNodeName.trim();
    if (!name || this.mutating()) return;
    this.mutating.set(true);
    try {
      const res = await this.api.client.POST('/api/codebooks/{ref}/nodes', {
        params: { path: { ref: cbId } },
        body: {
          name,
          parent_id: parentId,
          definition: this.addNodeDef.trim(),
          migrate_parent_quotes: this.migrateParentQuotes,
        },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not add code'), 'error');
        return;
      }
      const created = res.data as Record<string, unknown>;
      this.cancelAddNode();
      await this.loadCodebookDetail(cbId);
      await this.loadAll();
      if (created['id']) {
        const nextId = String(created['id']);
        this.selectedNodeId.set(nextId);
        this.syncCodeQueryParam(nextId);
      }
      this.toast.show(`Added code "${name}"`, 'success');
    } finally {
      this.mutating.set(false);
    }
  }

  startEditNode(node: Record<string, unknown>): void {
    this.editingNodeId.set(String(node['id']));
    this.editNodeName = String(node['name'] ?? '');
    this.editNodeDef = String(node['definition'] ?? '');
    this.editNodeParent = node['parent_id'] ? String(node['parent_id']) : '';
    this.addingUnderParent.set(null);
    this.cancelMerge();
  }

  async saveEditNode(cbId: string, codeId: string): Promise<void> {
    const name = this.editNodeName.trim();
    if (!name || this.mutating()) return;
    this.mutating.set(true);
    try {
      const cur = this.selectedNode();
      const oldParent = cur?.['parent_id'] ? String(cur['parent_id']) : '';
      const moved = this.editNodeParent !== oldParent;
      const res = await this.api.client.PATCH('/api/codebooks/{ref}/nodes/{code_id}', {
        params: { path: { ref: cbId, code_id: codeId } },
        body: {
          name,
          definition: this.editNodeDef.trim(),
          move_parent: moved,
          parent_id: moved ? (this.editNodeParent || null) : undefined,
        },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not update code'), 'error');
        return;
      }
      this.editingNodeId.set('');
      await this.loadCodebookDetail(cbId);
      this.toast.show('Code updated', 'success');
    } finally {
      this.mutating.set(false);
    }
  }

  async checkNode(cbId: string, codeId: string, verdict: 'accept' | 'reject'): Promise<void> {
    if (this.mutating()) return;
    this.mutating.set(true);
    try {
      const res = await this.api.client.POST('/api/codebooks/{ref}/nodes/{code_id}/check', {
        params: { path: { ref: cbId, code_id: codeId } },
        body: { verdict, note: '' },
      });
      if (res.error) {
        this.toast.show('Could not update code check', 'error');
        return;
      }
      await this.loadCodebookDetail(cbId);
      await this.loadAll();
      this.toast.show(verdict === 'accept' ? 'Code approved (promoted to Human)' : 'Code rejected', 'success');
    } finally {
      this.mutating.set(false);
    }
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
    this.mutating.set(true);
    try {
      const targetId = this.mergeTargetId;
      const res = await this.api.client.POST('/api/codebooks/{ref}/nodes/{code_id}/merge', {
        params: { path: { ref: cbId, code_id: targetId } },
        body: { source_ids: [sourceId] },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Merge failed'), 'error');
        return;
      }
      this.cancelMerge();
      await this.loadCodebookDetail(cbId);
      this.selectedNodeId.set(targetId);
      this.syncCodeQueryParam(targetId);
      await this.loadAll();
      this.toast.show('Merged code into target leaf', 'success');
    } finally {
      this.mutating.set(false);
    }
  }

  async deleteNode(cbId: string, codeId: string): Promise<void> {
    if (this.mutating()) return;
    this.mutating.set(true);
    try {
      const res = await this.api.client.DELETE('/api/codebooks/{ref}/nodes/{code_id}', {
        params: { path: { ref: cbId, code_id: codeId } },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not delete code'), 'error');
        return;
      }
      this.confirmDeleteNodeId.set('');
      this.selectedNodeId.set('');
      await this.loadCodebookDetail(cbId);
      this.syncCodeQueryParam(this.selectedNodeId() || null);
      await this.loadAll();
      this.toast.show('Code deleted', 'info');
    } finally {
      this.mutating.set(false);
    }
  }

  async checkSingleAssignment(cbId: string, codeId: string, quoteId: string, verdict: 'accept' | 'reject'): Promise<void> {
    if (this.mutating()) return;
    this.mutating.set(true);
    try {
      const res = await this.api.client.POST('/api/codebooks/{ref}/assignments/check', {
        params: { path: { ref: cbId } },
        body: { items: [{ code_id: codeId, quote_id: quoteId }], verdict, note: '' },
      });
      if (res.error) {
        this.toast.show('Action failed', 'error');
        return;
      }
      await this.loadCodebookDetail(cbId);
      await this.loadAll();
      this.toast.show(verdict === 'accept' ? 'Coding approved (promoted to Human)' : 'Coding rejected', 'success');
    } finally {
      this.mutating.set(false);
    }
  }

  startRejectAssignment(key: string): void {
    this.rejectingKey.set(key);
    this.rejectReason = '';
  }

  async confirmRejectAssignment(cbId: string, codeId: string, quoteId: string): Promise<void> {
    if (this.mutating()) return;
    this.mutating.set(true);
    try {
      const res = await this.api.client.POST('/api/codebooks/{ref}/assignments/check', {
        params: { path: { ref: cbId } },
        body: { items: [{ code_id: codeId, quote_id: quoteId }], verdict: 'reject', note: this.rejectReason.trim() },
      });
      if (res.error) {
        this.toast.show('Could not reject coding', 'error');
        return;
      }
      this.rejectingKey.set('');
      this.rejectReason = '';
      await this.loadCodebookDetail(cbId);
      await this.loadAll();
      this.toast.show('Coding rejected', 'info');
    } finally {
      this.mutating.set(false);
    }
  }

  async approveAllVisible(cbId: string): Promise<void> {
    const items = this.pendingInVisible().map((a) => ({
      code_id: String(a['code_id']),
      quote_id: String(a['quote_id']),
    }));
    if (items.length === 0 || this.mutating()) return;
    this.mutating.set(true);
    try {
      const res = await this.api.client.POST('/api/codebooks/{ref}/assignments/check', {
        params: { path: { ref: cbId } },
        body: { items, verdict: 'accept', note: '' },
      });
      if (res.error) {
        this.toast.show('Batch approval failed', 'error');
        return;
      }
      await this.loadCodebookDetail(cbId);
      await this.loadAll();
      this.toast.show(`Approved ${items.length} AI coding(s)`, 'success');
    } finally {
      this.mutating.set(false);
    }
  }

  async moveAssignmentTo(cbId: string, fromCodeId: string, quoteId: string, selectEl: HTMLSelectElement): Promise<void> {
    const toCodeId = selectEl.value;
    if (!toCodeId) return;
    if (this.mutating()) {
      selectEl.value = '';
      return;
    }
    this.mutating.set(true);
    try {
      const res = await this.api.client.POST('/api/codebooks/{ref}/assignments/move', {
        params: { path: { ref: cbId } },
        body: { from_code_id: fromCodeId, quote_id: quoteId, to_code_id: toCodeId },
      });
      selectEl.value = '';
      if (res.error) {
        this.toast.show(extractError(res.error, 'Move failed'), 'error');
        return;
      }
      await this.loadCodebookDetail(cbId);
      this.toast.show('Moved passage to leaf code', 'success');
    } finally {
      this.mutating.set(false);
    }
  }

  async unassign(cbId: string, codeId: string, quoteId: string): Promise<void> {
    if (this.mutating()) return;
    this.mutating.set(true);
    try {
      const res = await this.api.client.DELETE('/api/codebooks/{ref}/assignments', {
        params: { path: { ref: cbId }, query: { code_id: codeId, quote_id: quoteId } },
      });
      this.confirmUnassignKey.set('');
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not unassign passage'), 'error');
        return;
      }
      await this.loadCodebookDetail(cbId);
      await this.loadAll();
      this.toast.show('Passage unassigned', 'info');
    } finally {
      this.mutating.set(false);
    }
  }

  async createFindingFromCode(node: Record<string, unknown>): Promise<void> {
    const stmt = this.synthStatement.trim();
    const qids = this.activeQuoteIdsInVisible();
    if (!stmt || qids.length === 0 || this.mutating()) return;
    this.mutating.set(true);
    try {
      const res = await this.api.client.POST('/api/knowledge/items', {
        body: {
          kind: 'synthesized',
          statement: stmt,
          design: 'qualitative coding',
          scope_text: String(node['path'] ?? ''),
          quote_ids: qids,
        },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not create finding'), 'error');
        return;
      }
      this.synthStatement = '';
      this.synthOpen.set(false);
      this.toast.show(`Created finding grounded in ${qids.length} coded quote(s)`, 'success');
    } finally {
      this.mutating.set(false);
    }
  }

  async runAiCoding(cb: Record<string, unknown>): Promise<void> {
    if (this.runningAi()) return;
    this.runningAi.set(true);
    try {
      const quoteScope = (val: string) => (/[\s"'\\]/.test(val) ? JSON.stringify(val) : val);
      const parts = [String(cb['slug']), `--mode ${this.aiMode()}`];
      const tgt = this.aiTarget();
      if (tgt.startsWith('src:')) parts.push(`--source ${tgt.slice(4)}`);
      else if (tgt.startsWith('study:')) parts.push(`--in ${quoteScope('study:' + tgt.slice(6))}`);
      else if (tgt.startsWith('col:')) parts.push(`--in ${quoteScope('collection:' + tgt.slice(4))}`);
      const chosenModel = this.aiModel().trim();
      const res = await this.api.client.POST('/api/jobs', {
        body: { cmd: 'code', text: parts.join(' '), model: chosenModel || null },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not start /code'), 'error');
        return;
      }
      this.toast.show(
        `Started /code (${this.aiMode()}) on ${String(cb['slug'])}${chosenModel ? ` (${chosenModel})` : ''}`,
        'success',
      );
    } finally {
      this.runningAi.set(false);
    }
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
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${String(cb['slug'] || 'codebook')}-matrix.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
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

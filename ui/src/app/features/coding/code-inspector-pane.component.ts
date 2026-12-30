import { Component, inject, input, output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { CiteModalService } from '../../core/cite-modal.service';
import { CheckBadgeComponent } from '../../shared/check-badge.component';
import { OwnerBadgeComponent } from '../../shared/owner-badge.component';
import type { AssignFilter } from './coding-helpers';

@Component({
  selector: 'lk-code-inspector-pane',
  standalone: true,
  imports: [FormsModule, OwnerBadgeComponent, CheckBadgeComponent],
  template: `
    <section class="inspector-pane" aria-label="Code details and coded passages">
      @if (node(); as n) {
        @let nid = String(n['id']);
        @let depth = Number(n['depth'] || 1);
        <div class="card inspector-head">
          <div class="row between wrap mb-xs">
            <div class="row wrap">
              <span class="tier-tag mono">Tier {{ depth }}</span>
              <span class="chip">{{ n['is_leaf'] ? 'Leaf code' : 'Group (rolled up)' }}</span>
              <lk-owner-badge
                [owner]="String(n['owner'] || 'human')"
                [originActor]="n['origin_actor'] ? String(n['origin_actor']) : null"
                [originModel]="n['origin_model'] ? String(n['origin_model']) : null"
                [approvedAt]="n['approved_at'] ? String(n['approved_at']) : null"
              />
              <lk-check-badge [state]="String(n['check_state'] || 'unchecked')" />
            </div>
            <div class="row wrap">
              @if (n['owner'] !== 'human') {
                <button type="button" class="primary sm" [disabled]="mutating()" (click)="checkNode.emit({ codeId: nid, verdict: 'accept' })">✓ Approve code</button>
              }
              @if (n['check_state'] !== 'rejected' && n['owner'] !== 'human') {
                <button type="button" class="ghost sm" [disabled]="mutating()" (click)="checkNode.emit({ codeId: nid, verdict: 'reject' })">✗ Reject</button>
              }
              @if (depth < 3) {
                <button type="button" class="sm" (click)="openAddChild.emit(nid)">+ Tier {{ depth + 1 }} child</button>
              }
              <button type="button" class="sm" (click)="startEditNode.emit(n)">Edit</button>
              @if (n['is_leaf'] && otherLeafNodesForSelected().length > 0) {
                <button type="button" class="sm" (click)="toggleMerge.emit()">Merge…</button>
              }
              @if (confirmDeleteNodeId() !== nid) {
                <button type="button" class="ghost sm danger-text" (click)="confirmDeleteNodeChange.emit(nid)">Delete</button>
              }
            </div>
          </div>

          @if (confirmDeleteNodeId() === nid) {
            @let impact = deleteImpact();
            <div class="delete-confirm-box row between wrap mb-xs" role="alert">
              <span>
                @if (impact.descendantCount > 0) {
                  Delete <strong>“{{ n['name'] }}”</strong> with
                  <strong>{{ impact.descendantCount }}</strong> descendant code(s) and
                  <strong>{{ impact.passageCount }}</strong> coded passage(s)?
                } @else {
                  Delete <strong>“{{ n['name'] }}”</strong> and
                  <strong>{{ impact.passageCount }}</strong> coded passage(s)?
                }
                This cannot be undone.
              </span>
              <div class="row nowrap">
                <button type="button" class="danger sm" [disabled]="mutating()" (click)="deleteNode.emit(nid)">
                  Confirm delete
                </button>
                <button type="button" class="ghost sm" [disabled]="mutating()" (click)="confirmDeleteNodeChange.emit('')">
                  Cancel
                </button>
              </div>
            </div>
          }

          <div class="breadcrumb muted">{{ n['path'] }}</div>
          @if (n['definition']) {
            <p class="node-def">{{ n['definition'] }}</p>
          } @else {
            <p class="muted small-note">No coding rule / definition set yet.</p>
          }

          @if (editingNodeId() === nid) {
            <form class="sub-edit stack mt-sm" (ngSubmit)="saveEditNode.emit(nid)">
              <label class="field">
                <span class="label">Name</span>
                <input type="text" [ngModel]="editNodeName()" (ngModelChange)="editNodeNameChange.emit($event)" name="enName" required />
              </label>
              <label class="field">
                <span class="label">Definition / coding rule</span>
                <textarea [ngModel]="editNodeDef()" (ngModelChange)="editNodeDefChange.emit($event)" name="enDef" rows="2" placeholder="When to apply or exclude this code…"></textarea>
              </label>
              <label class="field">
                <span class="label">Parent (max 3 tiers)</span>
                <select [ngModel]="editNodeParent()" (ngModelChange)="editNodeParentChange.emit($event)" name="enParent">
                  <option value="">— Tier 1 (Top-level category) —</option>
                  @for (p of validParents(); track String(p['id'])) {
                    <option [value]="String(p['id'])">T{{ p['depth'] }}: {{ p['path'] }}</option>
                  }
                </select>
              </label>
              <div class="row between">
                <button type="button" class="ghost sm" (click)="cancelEditNode.emit()">Cancel</button>
                <button type="submit" class="primary sm" [disabled]="!editNodeName().trim() || mutating()">Save</button>
              </div>
            </form>
          }

          @if (addingUnderParent() === nid) {
            <form class="sub-edit stack mt-sm" (ngSubmit)="submitAddChild.emit(nid)">
              <strong class="small-h">Add Tier {{ depth + 1 }} child under “{{ n['name'] }}”</strong>
              <input type="text" [ngModel]="addNodeName()" (ngModelChange)="addNodeNameChange.emit($event)" name="childName" placeholder="Child code name…" required />
              <input type="text" [ngModel]="addNodeDef()" (ngModelChange)="addNodeDefChange.emit($event)" name="childDef" placeholder="Coding rule / definition (optional)" />
              @if (Number(n['direct_count'] || 0) > 0) {
                <label class="check-inline warn-note">
                  <input type="checkbox" [ngModel]="migrateParentQuotes()" (ngModelChange)="migrateParentQuotesChange.emit($event)" name="migQuotes" />
                  <span>
                    Move {{ n['direct_count'] }} coded passage(s) from “{{ n['name'] }}” into this new child (required for leaf-only coding)
                  </span>
                </label>
              }
              <div class="row between">
                <button type="button" class="ghost sm" (click)="cancelAddChild.emit()">Cancel</button>
                <button
                  type="submit"
                  class="primary sm"
                  [disabled]="!addNodeName().trim() || (Number(n['direct_count'] || 0) > 0 && !migrateParentQuotes()) || mutating()"
                >
                  Add child
                </button>
              </div>
            </form>
          }

          @if (mergeOpen()) {
            <form class="sub-edit row wrap mt-sm" (ngSubmit)="submitMerge.emit(nid)">
              <span class="label">
                Merge {{ n['direct_count'] ?? 0 }} passage(s) from “{{ n['name'] }}” into target leaf and delete this code:
              </span>
              <select [ngModel]="mergeTargetId()" (ngModelChange)="mergeTargetIdChange.emit($event)" name="mergeTgt" class="grow" required>
                <option value="">Select target leaf code…</option>
                @for (lf of otherLeafNodesForSelected(); track String(lf['id'])) {
                  <option [value]="String(lf['id'])">{{ lf['path'] }}</option>
                }
              </select>
              <button type="submit" class="primary sm" [disabled]="!mergeTargetId() || mutating()">Merge</button>
              <button type="button" class="ghost sm" (click)="cancelMerge.emit()">Cancel</button>
            </form>
          }
        </div>

        <div class="row between wrap pass-bar">
          <div class="row wrap">
            <span class="pane-kicker">
              Passages ({{ visibleAssignments().length }})
              @if (sourceFilterId()) {
                · {{ sourceFilterLabel() }}
                <button type="button" class="link-btn sm-link" (click)="sourceFilterChange.emit('')">Clear</button>
              }
            </span>
            <div class="row chip-row">
              <button type="button" class="pill" [class.active]="assignFilter() === 'active'" (click)="assignFilterChange.emit('active')">Active</button>
              <button type="button" class="pill" [class.active]="assignFilter() === 'pending_ai'" (click)="assignFilterChange.emit('pending_ai')">AI ○</button>
              <button type="button" class="pill" [class.active]="assignFilter() === 'human'" (click)="assignFilterChange.emit('human')">Human ✓</button>
              <button type="button" class="pill" [class.active]="assignFilter() === 'rejected'" (click)="assignFilterChange.emit('rejected')">Rejected ✗</button>
            </div>
          </div>

          <div class="row wrap">
            @if (pendingCount() > 0) {
              <button type="button" class="primary sm" [disabled]="mutating()" (click)="approveAllVisible.emit()">
                ✓ Approve all AI ({{ pendingCount() }})
              </button>
            }
            @if (activeQuoteCount() > 0) {
              <button type="button" class="sm" (click)="toggleSynth.emit()">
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
            (ngModelChange)="passageSearchChange.emit($event)"
            name="passSearch"
            placeholder="Search passages by text, speaker, source, or study…"
            aria-label="Search passages"
          />
          @if (availablePassageSources().length > 0) {
            <select
              class="compact-sel"
              [ngModel]="sourceFilterId()"
              (ngModelChange)="sourceFilterChange.emit($event)"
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
              (ngModelChange)="studyFilterChange.emit($event)"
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
              (ngModelChange)="speakerFilterChange.emit($event)"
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
            <button type="button" class="ghost sm" (click)="clearPassageFilters.emit()">Clear filters</button>
          }
        </div>

        @if (synthOpen()) {
          <form class="card stack sub-form mb-sm" (ngSubmit)="createFinding.emit(n)">
            <strong class="small-h">Synthesize Finding from {{ activeQuoteCount() }} coded passage(s)</strong>
            <textarea
              [ngModel]="synthStatement()"
              (ngModelChange)="synthStatementChange.emit($event)"
              name="synthStmt"
              rows="2"
              placeholder="e.g. 4 of 6 participants reported disrupted sleep following night shifts…"
              required
            ></textarea>
            <div class="row between">
              <button type="button" class="ghost sm" (click)="closeSynth.emit()">Cancel</button>
              <button type="submit" class="primary sm" [disabled]="!synthStatement().trim() || mutating()">Create Finding</button>
            </div>
          </form>
        }

        @if (visibleAssignments().length === 0) {
          <div class="empty">
            @if (hasPassageFilters()) {
              No coded passages match the active filter.
              <button type="button" class="sm ml-xs" (click)="clearPassageFilters.emit()">Clear filters</button>
            } @else if (n['is_leaf']) {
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
                      (click)="openPassageInReader.emit(a)"
                    >
                      {{ a['source_slug'] }}
                    </button>
                    <span class="mono muted">{{ formatLocatorFn()(a) }}</span>
                    @if (a['speaker']) {
                      <span class="chip">{{ a['speaker'] }}</span>
                    }
                    @if (!n['is_leaf']) {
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

                @if (a['note']) {
                  <div class="pass-memo"><span class="muted">Memo:</span> {{ a['note'] }}</div>
                }
                @if (a['check_note']) {
                  <div class="pass-memo reject-note">Note: {{ a['check_note'] }}</div>
                }
                <p class="pass-quote lk-quote-box">“{{ a['quote_text'] }}”</p>

                @if (rejectingKey() === key) {
                  <form class="row mt-xs" (ngSubmit)="confirmRejectAssignment.emit({ codeId: String(a['code_id']), quoteId: String(a['quote_id']) })">
                    <input
                      type="text"
                      [ngModel]="rejectReason()"
                      (ngModelChange)="rejectReasonChange.emit($event)"
                      name="rejReason"
                      class="grow"
                      placeholder="Why reject? (guides future AI /code runs)…"
                    />
                    <button type="submit" class="danger sm" [disabled]="mutating()">Reject</button>
                    <button type="button" class="ghost sm" [disabled]="mutating()" (click)="cancelRejectAssignment.emit()">Cancel</button>
                  </form>
                } @else {
                  <div class="row between wrap pass-actions">
                    <div class="row wrap">
                      @if (a['owner'] !== 'human' || a['check_state'] !== 'checked') {
                        <button
                          type="button"
                          class="primary sm"
                          [disabled]="mutating()"
                          (click)="checkAssignment.emit({ codeId: String(a['code_id']), quoteId: String(a['quote_id']), verdict: 'accept' })"
                        >
                          ✓ Approve
                        </button>
                      }
                      @if (a['check_state'] !== 'rejected') {
                        <button type="button" class="ghost sm" [disabled]="mutating()" (click)="startRejectAssignment.emit(key)">✗ Reject</button>
                      }
                      <button type="button" class="ghost sm" (click)="cite.openQuote(String(a['quote_id']))">Inspect quote</button>
                    </div>

                    <div class="row">
                      @if (otherLeafNodesFn()(String(a['code_id'])).length > 0) {
                        <select
                          class="compact-sel"
                          [value]="''"
                          [disabled]="mutating()"
                          aria-label="Move passage to another leaf code"
                          (change)="moveAssignment.emit({ fromCodeId: String(a['code_id']), quoteId: String(a['quote_id']), selectEl: $any($event.target) })"
                        >
                          <option value="">Move to leaf…</option>
                          @for (lf of otherLeafNodesFn()(String(a['code_id'])); track String(lf['id'])) {
                            <option [value]="String(lf['id'])">{{ lf['path'] }}</option>
                          }
                        </select>
                      }
                      @if (confirmUnassignKey() === key) {
                        <button
                          type="button"
                          class="danger sm"
                          [disabled]="mutating()"
                          (click)="unassign.emit({ codeId: String(a['code_id']), quoteId: String(a['quote_id']) })"
                        >
                          Confirm unassign
                        </button>
                        <button type="button" class="ghost sm" [disabled]="mutating()" (click)="confirmUnassignChange.emit('')">Cancel</button>
                      } @else {
                        <button
                          type="button"
                          class="ghost sm danger-text"
                          [disabled]="mutating()"
                          (click)="confirmUnassignChange.emit(key)"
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
  `,
  styles: [`
    :host { display: flex; flex-direction: column; min-height: 0; overflow: hidden; }
    .inspector-pane {
      flex: 1 1 auto;
      min-height: 0;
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
    .tier-tag {
      font-size: 0.68rem;
      padding: 0.04rem 0.3rem;
      border-radius: 4px;
      background: var(--surface-2);
      color: var(--muted);
      flex: 0 0 auto;
    }
    .delete-confirm-box {
      padding: 0.55rem 0.75rem;
      border: 1px solid var(--danger-fg);
      border-radius: var(--radius-sm);
      background: var(--danger-bg);
      color: var(--danger-fg);
      font-size: 0.84rem;
      gap: 0.5rem;
    }
    .inspector-head { margin-bottom: 0.85rem; }
    .breadcrumb { font-size: 0.92rem; font-weight: 600; color: var(--text); margin-bottom: 0.25rem; }
    .node-def { margin: 0.2rem 0 0; font-size: 0.86rem; line-height: 1.45; }
    .small-note { font-size: 0.8rem; margin: 0.2rem 0 0; }
    .small-h { font-size: 0.84rem; }
    .sub-form { padding: 0.7rem; gap: 0.5rem; }
    .sub-edit { padding-top: 0.65rem; border-top: 1px solid var(--border); }
    .warn-note { font-size: 0.8rem; color: var(--warn-fg); background: var(--warn-bg); padding: 0.4rem 0.55rem; border-radius: var(--radius-sm); }

    .pass-bar { margin-bottom: 0.5rem; gap: 0.5rem; }
    .pass-filter-bar { gap: 0.45rem; }
    .pass-search { min-width: 180px; min-height: 28px; font-size: 0.82rem; }
    .chip-row { gap: 4px; }
    .pass-list { display: flex; flex-direction: column; gap: 0.55rem; }
    .pass-card { padding: 0.7rem 0.85rem; }
    .pass-quote { margin: 0.2rem 0 0.35rem; font-size: 0.88rem; line-height: 1.5; }
    .pass-memo { font-size: 0.84rem; line-height: 1.44; color: var(--text); margin-bottom: 0.25rem; }
    .reject-note { color: var(--danger-fg); }
    .pass-actions { margin-top: 0.4rem; padding-top: 0.4rem; border-top: 1px solid var(--border); gap: 0.4rem; }
    .compact-sel { max-width: 185px; font-size: 0.78rem; }
    .leaf-chip { background: var(--accent-soft); color: var(--accent); }
    .wrap { flex-wrap: wrap; }
    .sm-link { font-size: 0.76rem; margin-left: 0.35rem; }
  `],
})
export class CodeInspectorPaneComponent {
  readonly cite = inject(CiteModalService);
  readonly String = String;
  readonly Number = Number;

  readonly node = input<Record<string, unknown> | null>(null);
  readonly mutating = input<boolean>(false);
  readonly confirmDeleteNodeId = input<string>('');
  readonly deleteImpact = input<{ descendantCount: number; passageCount: number }>({ descendantCount: 0, passageCount: 0 });
  readonly otherLeafNodesForSelected = input<Record<string, unknown>[]>([]);
  readonly otherLeafNodesFn = input<(excludeId: string) => Record<string, unknown>[]>(() => []);
  readonly validParents = input<Record<string, unknown>[]>([]);
  readonly formatLocatorFn = input<(a: Record<string, unknown>) => string>(() => '');

  readonly editingNodeId = input<string>('');
  readonly editNodeName = input<string>('');
  readonly editNodeDef = input<string>('');
  readonly editNodeParent = input<string>('');

  readonly addingUnderParent = input<string | null>(null);
  readonly addNodeName = input<string>('');
  readonly addNodeDef = input<string>('');
  readonly migrateParentQuotes = input<boolean>(false);

  readonly mergeOpen = input<boolean>(false);
  readonly mergeTargetId = input<string>('');

  readonly assignFilter = input<AssignFilter>('active');
  readonly sourceFilterId = input<string>('');
  readonly sourceFilterLabel = input<string>('');
  readonly passageSearch = input<string>('');
  readonly studyFilter = input<string>('');
  readonly speakerFilter = input<string>('');
  readonly hasPassageFilters = input<boolean>(false);
  readonly availablePassageSources = input<Array<{ id: string; label: string }>>([]);
  readonly availablePassageStudies = input<string[]>([]);
  readonly availablePassageSpeakers = input<string[]>([]);
  readonly visibleAssignments = input<Record<string, unknown>[]>([]);
  readonly pendingCount = input<number>(0);
  readonly activeQuoteCount = input<number>(0);

  readonly synthOpen = input<boolean>(false);
  readonly synthStatement = input<string>('');
  readonly rejectingKey = input<string>('');
  readonly rejectReason = input<string>('');
  readonly confirmUnassignKey = input<string>('');

  readonly checkNode = output<{ codeId: string; verdict: 'accept' | 'reject' }>();
  readonly openAddChild = output<string>();
  readonly cancelAddChild = output<void>();
  readonly submitAddChild = output<string>();
  readonly addNodeNameChange = output<string>();
  readonly addNodeDefChange = output<string>();
  readonly migrateParentQuotesChange = output<boolean>();

  readonly startEditNode = output<Record<string, unknown>>();
  readonly cancelEditNode = output<void>();
  readonly saveEditNode = output<string>();
  readonly editNodeNameChange = output<string>();
  readonly editNodeDefChange = output<string>();
  readonly editNodeParentChange = output<string>();

  readonly toggleMerge = output<void>();
  readonly cancelMerge = output<void>();
  readonly submitMerge = output<string>();
  readonly mergeTargetIdChange = output<string>();

  readonly confirmDeleteNodeChange = output<string>();
  readonly deleteNode = output<string>();

  readonly assignFilterChange = output<AssignFilter>();
  readonly sourceFilterChange = output<string>();
  readonly passageSearchChange = output<string>();
  readonly studyFilterChange = output<string>();
  readonly speakerFilterChange = output<string>();
  readonly clearPassageFilters = output<void>();

  readonly approveAllVisible = output<void>();
  readonly toggleSynth = output<void>();
  readonly closeSynth = output<void>();
  readonly synthStatementChange = output<string>();
  readonly createFinding = output<Record<string, unknown>>();

  readonly openPassageInReader = output<Record<string, unknown>>();
  readonly checkAssignment = output<{ codeId: string; quoteId: string; verdict: 'accept' | 'reject' }>();
  readonly startRejectAssignment = output<string>();
  readonly cancelRejectAssignment = output<void>();
  readonly rejectReasonChange = output<string>();
  readonly confirmRejectAssignment = output<{ codeId: string; quoteId: string }>();
  readonly moveAssignment = output<{ fromCodeId: string; quoteId: string; selectEl: HTMLSelectElement }>();
  readonly confirmUnassignChange = output<string>();
  readonly unassign = output<{ codeId: string; quoteId: string }>();
}

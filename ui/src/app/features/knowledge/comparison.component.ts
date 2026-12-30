import { Component, ElementRef, afterRenderEffect, computed, effect, inject, input, output, signal, untracked, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ApiService } from '../../core/api.service';
import { CiteModalService } from '../../core/cite-modal.service';
import {
  type Candidate, type Capability, type CellEvidence, type CellValue, type CompareCell, type CompareTable, type Comparison,
  VALUE_LABELS, basisText, compareTypeLabel, contrast, counted, remaining, resultText,
} from '../../core/comparison';
import { EventsService, watchEventsTables } from '../../core/events.service';
import { ToastService } from '../../core/toast.service';
import { extractError, formatClaimTypeSlug, kindLabel, scrollIntoViewRespectingMotion } from '../../core/ui-utils';
import { WorkspaceStateService } from '../../core/workspace-state.service';
import { CheckBadgeComponent } from '../../shared/check-badge.component';
import { ExportMenuComponent } from '../../shared/export-menu.component';
import { OwnerBadgeComponent } from '../../shared/owner-badge.component';

type Row = Record<string, unknown>;

const TABLES = new Set([
  'compare_rows', 'compare_columns', 'compare_cells', 'compare_evidence', 'items', 'quotes', 'item_relations', 'methods', 'method_quotes', 'source_paper_rqs',
]);
const EVIDENCE_KINDS = new Set(['finding', 'cited', 'synthesized']);
const SHOWN_MATCHES = 12;

/** What each explanation, process or method can do for one question, with the evidence behind every cell. */
@Component({
  selector: 'lk-comparison',
  standalone: true,
  imports: [FormsModule, CheckBadgeComponent, ExportMenuComponent, OwnerBadgeComponent],
  template: `
    <section class="stack compare" aria-label="Comparison">
      <div class="row between compare-head">
        <label class="row candidate-picker">
          <span class="label nowrap">Add a candidate</span>
          <select
            #candSelect
            class="candidate-select"
            [ngModel]="selectedCandidate()"
            (ngModelChange)="onPickCandidate($event, candSelect)"
            [disabled]="busy() || choices().length === 0"
          >
            <option value="" disabled>{{ choices().length === 0 ? 'All available added' : 'Choose…' }}</option>
            @for (g of choices(); track g.key) {
              <optgroup [label]="g.label">
                @for (o of g.options; track o.ref) {
                  <option [value]="o.ref" [title]="o.name">{{ clipOption(o.name) }}</option>
                }
              </optgroup>
            }
          </select>
        </label>
        <span class="row">
          <button type="button" class="sm" [disabled]="busy()" title="An agent reads your sources and fills empty cells with evidence. They stay unchecked until you approve them." (click)="suggest()">Suggest cells (/propose)</button>
          @if (tables().length > 0) {
            <button type="button" class="ghost sm" title="Paste it on a line of its own in a note: the comparison is shown there and stays current" (click)="copyLink()">Copy for a note</button>
            <lk-export-menu kind="comparison" [entityId]="rqId()" [compact]="true" [includeCsv]="true" />
          }
        </span>
      </div>
      @if (untypedCount() > 0) {
        <p class="muted mb-0">{{ untypedCount() }} not listed: open them under Claims and choose whether each is an explanation or a process.</p>
      }
      @if (untypedEntries().length > 0) {
        <div class="untyped-notice" role="status">
          <span class="muted">Not shown in a table (no comparison type — assign a custom type under Claims or remove):</span>
          <div class="untyped-list">
            @for (u of untypedEntries(); track u.id) {
              <div class="row between untyped-row">
                <button type="button" class="link-btn prose" (click)="cite.openItem(u.ref)">{{ u.name }}</button>
                <button type="button" class="ghost sm" [disabled]="busy()" [attr.aria-label]="'Remove ' + u.name" (click)="remove(u.id)">Remove</button>
              </div>
            }
          </div>
        </div>
      }
      @if (data() && tables().length === 0) {
        <p class="muted mb-0">Add the methods or custom claim types that address this question, then the capabilities it asks for. Each cell needs evidence.</p>
      }

      @if (tables().length > 0) {
        <div class="row">
          <label class="row"><input type="checkbox" [ngModel]="differences()" (ngModelChange)="differences.set($event)" />Only differences</label>
          <label class="row"><input type="checkbox" [ngModel]="checkedOnly()" (ngModelChange)="checkedOnly.set($event)" />Only approved cells (✓)</label>
        </div>
      }

      @for (t of tables(); track t.type) {
        @let view = contrast(t, { checkedOnly: checkedOnly(), differences: differences(), picked: picked() });
        <div class="stack">
          <div class="row">
            <h3 class="mb-0">{{ tableTypeLabel(t.type) }}</h3>
            @if (differences() && view.agreed > 0) { <span class="muted">{{ view.agreed }} hidden: all agree</span> }
            @if (view.candidates.length < t.candidates.length) { <button type="button" class="ghost sm" (click)="picked.set(none)">Show all {{ t.candidates.length }}</button> }
          </div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Candidate</th>
                  @for (c of view.capabilities; track c.id) {
                    <th scope="col">
                      <button type="button" class="ghost sm star" [attr.aria-pressed]="c.essential" [attr.aria-label]="c.name + ' is essential'" title="Essential: a candidate must be able to do this" [disabled]="busy()" (click)="toggleEssential(c)">{{ c.essential ? '★' : '☆' }}</button>
                      <button type="button" class="link-btn" [title]="c.description" (click)="openCapability(c)">{{ c.name }}</button>
                      @if (c.mixed_conditions) { <span class="mixed" title="Metric, dataset or setting differ between the results in this column">Not directly comparable</span> }
                    </th>
                  }
                </tr>
              </thead>
              <tbody>
                @for (r of view.candidates; track r.id) {
                  <tr>
                    <th scope="row">
                      @if (r.type === 'method') { {{ r.name }} } @else { <button type="button" class="link-btn prose" (click)="cite.openItem(r.ref)">{{ r.name }}</button> }
                      @if (r.withdrawn) { <span class="mixed">Retracted or rejected</span> }
                      @for (a of r.aims; track a.id) { <span class="aim">{{ r.source_slug }} asks: {{ a.question }}</span> }
                      @for (c of r.critiques; track c.id) { <span class="aim warn">Critique: {{ c.note }}</span> }
                      <span class="row">
                        @if (t.candidates.length > 2) {
                          <label class="row aim"><input type="checkbox" [ngModel]="picked().has(r.id)" (ngModelChange)="togglePicked(r.id)" [attr.aria-label]="'Put ' + r.name + ' side by side'" />Side by side</label>
                        }
                        @if (r.type !== 'method') { <button type="button" class="ghost sm" (click)="openMap.emit(r.ref)">Map</button> }
                        <button type="button" class="ghost sm" [disabled]="busy()" [attr.aria-label]="'Remove ' + r.name" (click)="remove(r.id)">Remove</button>
                      </span>
                    </th>
                    @for (c of view.capabilities; track c.id) {
                      <td>
                        @let x = shownCell(r, c);
                        <button type="button" class="cell" [attr.data-value]="x?.value" [class.dim]="x?.check_state === 'rejected'" [class.active]="isOpen(r, c)"
                          [attr.aria-label]="r.name + ', ' + c.name + ': ' + (x ? valueLabels[x.value] : 'empty')" (click)="openCell(t, r, c, $event.currentTarget)">
                          @if (x) {
                            <strong>{{ valueLabels[x.value] }}</strong>
                            <span>{{ basisText(x) }}</span>
                            @for (e of x.evidence; track e.id) { @if (resultText(e)) { <span class="mono">{{ resultText(e) }}</span> } }
                            <lk-check-badge [state]="x.check_state" />
                          } @else { <span class="muted">{{ r.cells[c.id] ? 'Not approved' : 'Fill in…' }}</span> }
                        </button>
                      </td>
                    }
                  </tr>
                }
              </tbody>
            </table>
          </div>
          @if (remaining(t, checkedOnly()); as left) {
            <div class="left" role="status">
              <strong>With the essentials (★) required:</strong>
              <ul>
                @for (c of left.meets; track c.id) { <li><span class="ok">Meets all:</span> {{ c.name }}</li> }
                @for (o of left.open; track o.candidate.id) { <li><span class="warn">Still open:</span> {{ o.candidate.name }} <span class="muted">({{ o.missing.join(', ') }})</span></li> }
                @for (o of left.out; track o.candidate.id) { <li><span class="bad">Ruled out:</span> {{ o.candidate.name }} <span class="muted">({{ o.missing.join(', ') }})</span></li> }
              </ul>
            </div>
          }
          <form class="row" (ngSubmit)="addCapability(t)">
            <input type="text" class="grow" [name]="'cap-' + t.type" [ngModel]="newCapability[t.type] || ''" (ngModelChange)="newCapability[t.type] = $event" [attr.aria-label]="'New capability for ' + tableTypeLabel(t.type)" placeholder="What should a candidate be able to do? e.g. predicts new results" />
            <button type="submit" class="sm" [disabled]="busy() || !(newCapability[t.type] || '').trim()">Add capability</button>
            @for (s of t.suggested; track s.name) {
              <button type="button" class="ghost sm" [title]="s.description" [disabled]="busy()" (click)="addCapability(t, s)">+ {{ s.name }}</button>
            }
          </form>

          @if (capability(); as c) {
            @if (inTable(t, c.id)) {
              <form #capEditorEl class="inline-panel stack" (ngSubmit)="saveCapability(c.id)">
                <label class="field"><span class="label">Capability</span><input type="text" name="cname" [(ngModel)]="capName" required /></label>
                <label class="field"><span class="label">When is it met?</span><input type="text" name="cdesc" [(ngModel)]="capDescription" /></label>
                <div class="row end">
                  <button type="button" class="ghost sm" [disabled]="busy()" (click)="remove(c.id)">Remove</button>
                  <button type="button" class="ghost sm" (click)="capability.set(null)">Cancel</button>
                  <button type="submit" class="primary sm" [disabled]="busy() || !capName.trim()">Save</button>
                </div>
              </form>
            }
          }

          @if (open(); as o) {
            @if (o.type === t.type) {
              <form #cellEditorEl class="inline-panel stack cell-editor" (ngSubmit)="saveCell()">
                @if (pendingAction()) {
                  <div class="discard-bar row between" role="alert">
                    <span>You have unsaved changes in this cell. Discard them?</span>
                    <span class="row">
                      <button type="button" class="ghost sm" (click)="pendingAction.set(null)">Keep editing</button>
                      <button type="button" class="danger sm" (click)="confirmDiscard()">Discard changes</button>
                    </span>
                  </div>
                }
                <div class="row between">
                  <strong>{{ o.row.name }} · {{ o.col.name }}</strong>
                  @if (current(); as x) {
                    <span class="row">
                      <lk-owner-badge [owner]="x.owner" [originActor]="x.origin_actor" [originModel]="x.origin_model" />
                      <lk-check-badge [state]="x.check_state" />
                    </span>
                  }
                </div>
                @if (o.col.description) { <p class="muted mb-0">Met when: {{ o.col.description }}</p> }
                @if (current()?.check_note) { <p class="muted mb-0">Rejected: {{ current()?.check_note }}</p> }
                <div class="row" role="radiogroup" aria-label="Value">
                  @for (v of values; track v) {
                    <label class="row"><input type="radio" name="value" [value]="v" [(ngModel)]="value" />{{ valueLabels[v] }}</label>
                  }
                </div>
                <label class="field">
                  <span class="label">{{ value === 'not_addressed' ? 'What was read without finding anything' : 'Why (optional)' }}</span>
                  <input type="text" name="note" [(ngModel)]="note" />
                </label>

                <span class="label">Evidence</span>
                @for (e of evidence(); track e.id) {
                  <div class="evidence" [class.dim]="e.withdrawn">
                    <button type="button" class="link-btn prose" (click)="cite.openTarget(e.id)">{{ e.kind === 'quote' ? '“' + e.text + '”' : e.text }}</button>
                    <span class="muted">{{ evidenceMeta(e) }}@if (e.withdrawn) { · retracted or rejected }</span>
                    @if (t.type === 'method') {
                      <span class="row">
                        @for (f of resultFields; track f.key) {
                          <input type="text" class="small" [name]="f.key + e.id" [(ngModel)]="e[f.key]" [attr.aria-label]="f.label" [placeholder]="f.label" />
                        }
                      </span>
                    }
                    <button type="button" class="ghost sm" (click)="drop(e.id)">Take out</button>
                  </div>
                }
                <input type="search" name="find" [ngModel]="query()" (ngModelChange)="query.set($event)" aria-label="Find evidence" placeholder="Find a passage or claim to add…" />
                <ul class="matches">
                  @for (m of matches(); track m.id) {
                    <li>
                      <button type="button" class="link-btn prose" (click)="add(m)">+ {{ m.kind === 'quote' ? '“' + m.text + '”' : m.text }}</button>
                      <span class="muted">{{ evidenceMeta(m) }}</span>
                    </li>
                  } @empty { <li class="muted">{{ pool() ? 'Nothing matches.' : 'Loading…' }}</li> }
                </ul>
                <p class="muted mb-0">A finding counts as tested. A passage or cited claim alone counts as stated.</p>

                @if (asking() === 'reject') {
                  <div class="stack">
                    <div class="row">
                      <input type="text" class="grow" name="reason" [(ngModel)]="reason" aria-label="Reason for rejecting" placeholder="Why is this wrong?" />
                      <button type="button" class="ghost sm" (click)="asking.set('')">Cancel</button>
                      <button type="button" class="danger sm" [disabled]="busy() || !reason.trim()" (click)="check('reject')">Reject</button>
                    </div>
                    @if (!reason.trim()) {
                      <span class="muted save-hint">Enter a reason above to enable Reject.</span>
                    }
                  </div>
                } @else if (asking() === 'clear') {
                  <div class="row between">
                    <span>Empty this cell? Its value and note are lost; the passages and claims stay.</span>
                    <span class="row">
                      <button type="button" class="ghost sm" (click)="asking.set('')">Cancel</button>
                      <button type="button" class="danger sm" [disabled]="busy()" (click)="clear()">Empty</button>
                    </span>
                  </div>
                } @else {
                  @if (saveDisabledReason(); as hint) {
                    <p class="muted save-hint mb-0">{{ hint }}</p>
                  }
                  <div class="row end">
                    @if (current(); as x) {
                      <button type="button" class="ghost sm" (click)="asking.set('clear')">Empty…</button>
                      @if (x.check_state !== 'rejected') { <button type="button" class="ghost sm" (click)="reason = ''; asking.set('reject')">✗ Reject…</button> }
                      @if (x.check_state !== 'checked') { <button type="button" class="sm" [disabled]="busy()" (click)="check('accept')">✓ Approve as it is</button> }
                    }
                    <button type="button" class="ghost sm" (click)="requestCloseCell()">Close</button>
                    <button type="submit" class="primary sm" [disabled]="busy() || !!saveDisabledReason()" [title]="saveDisabledReason() || 'Save cell'">Save</button>
                  </div>
                }
              </form>
            }
          }
        </div>
      }
    </section>
  `,
  styles: [`
    .compare { margin-top: 0.8rem; padding-top: 0.8rem; border-top: 1px solid var(--border); min-width: 0; }
    .compare-head { flex-wrap: wrap; gap: 0.5rem; }
    .candidate-picker { flex: 1 1 16rem; min-width: 0; max-width: 100%; }
    .candidate-select { flex: 1 1 12rem; min-width: 0; max-width: 100%; width: min(26rem, 100%); overflow: hidden; text-overflow: ellipsis; }
    .table-wrap { max-height: min(62vh, 520px); overflow: auto; }
    thead th { position: sticky; top: 0; z-index: 2; background: var(--surface); }
    thead th:first-child { left: 0; z-index: 3; }
    th { text-transform: none; letter-spacing: 0; }
    th[scope='row'] { position: sticky; left: 0; z-index: 1; background: var(--surface); min-width: 12rem; max-width: 22rem; font-size: 0.88rem; font-weight: 500; color: var(--text); text-align: left; vertical-align: top; }
    th[scope='row'] .link-btn { text-align: left; }
    td { min-width: 9rem; padding: 0.25rem; vertical-align: top; }
    .aim, .mixed { display: block; margin-top: 0.2rem; font-size: 0.8rem; font-weight: 400; color: var(--muted); }
    .mixed, .warn { color: var(--warn-fg); }
    .cell { display: grid; gap: 0.15rem; justify-content: start; justify-items: start; align-content: start; width: 100%; height: 100%; padding: 0.4rem 0.5rem; text-align: left; font-size: 0.82rem; font-weight: 400; white-space: normal; }
    .cell[data-value='yes'] strong { color: var(--ok-fg); }
    .cell[data-value='partly'] strong { color: var(--warn-fg); }
    .cell[data-value='no'] strong { color: var(--danger-fg); }
    .cell.active { border-color: var(--accent); box-shadow: inset 0 0 0 1px var(--accent); }
    .dim { opacity: 0.6; }
    .star { padding: 0 0.25rem; }
    .left { font-size: 0.88rem; }
    .left ul { margin: 0.25rem 0 0; padding-left: 1.1rem; }
    .ok { color: var(--ok-fg); }
    .bad { color: var(--danger-fg); }
    .inline-panel { padding: 0.8rem 1rem; border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface-2); }
    .untyped-notice { display: flex; flex-direction: column; gap: 0.35rem; padding: 0.55rem 0.75rem; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface-2); font-size: 0.84rem; }
    .untyped-list { display: flex; flex-direction: column; gap: 0.25rem; }
    .untyped-row { gap: 0.5rem; }
    .untyped-row .link-btn { text-align: left; font-weight: 400; }
    .discard-bar { padding: 0.5rem 0.7rem; border: 1px solid var(--warn-fg); border-radius: var(--radius-sm); background: var(--warn-bg); color: var(--warn-fg); font-size: 0.85rem; }
    .save-hint { font-size: 0.82rem; text-align: right; }
    .evidence { display: grid; gap: 0.2rem; justify-items: start; padding-left: 0.65rem; border-left: 2px solid var(--border); font-size: 0.88rem; }
    .evidence .link-btn, .matches .link-btn { text-align: left; font-weight: 400; }
    .matches li { display: flex; flex-wrap: wrap; gap: 0 0.6rem; align-items: baseline; }
    .small { width: 8.5rem; }
    .matches { display: grid; gap: 0.3rem; max-height: 14rem; margin: 0; padding: 0; overflow: auto; list-style: none; font-size: 0.86rem; }
  `],
})
export class ComparisonComponent {
  private readonly api = inject(ApiService);
  private readonly toast = inject(ToastService);
  private readonly events = inject(EventsService);
  readonly ws = inject(WorkspaceStateService, { optional: true });
  readonly cite = inject(CiteModalService);

  readonly rqId = input.required<string>();
  readonly items = input.required<Row[]>();
  readonly methods = input.required<Row[]>();
  /** An explanation or process to show on the evidence map. */
  readonly openMap = output<string>();

  readonly valueLabels = VALUE_LABELS;
  readonly values: CellValue[] = ['yes', 'partly', 'no', 'not_addressed'];
  readonly resultFields = [{ key: 'result', label: 'Reported value' }, { key: 'metric', label: 'Metric' }, { key: 'dataset', label: 'Dataset' }, { key: 'setting', label: 'Setting' }] as const;
  readonly basisText = basisText;
  readonly resultText = resultText;

  readonly contrast = contrast;
  readonly remaining = remaining;
  readonly none: ReadonlySet<string> = new Set();

  readonly data = signal<Comparison | null>(null);
  readonly differences = signal(false);
  readonly checkedOnly = signal(false);
  readonly picked = signal<ReadonlySet<string>>(this.none);
  readonly busy = signal(false);
  readonly selectedCandidate = signal('');
  readonly query = signal('');
  readonly asking = signal<'' | 'reject' | 'clear'>('');
  readonly capability = signal<Capability | null>(null);
  readonly open = signal<{ type: string; row: Candidate; col: Capability } | null>(null);
  readonly pendingAction = signal<(() => void) | null>(null);
  readonly evidence = signal<CellEvidence[]>([]);
  readonly quotes = signal<Row[] | null>(null);
  private readonly cellEditorEl = viewChild<ElementRef<HTMLElement>>('cellEditorEl');
  private readonly capEditorEl = viewChild<ElementRef<HTMLElement>>('capEditorEl');
  private readonly editorScrollTick = signal(0);
  private readonly capScrollTick = signal(0);
  private lastCellTrigger: HTMLElement | null = null;
  private initialCellSnapshot = '';
  newCapability: Record<string, string> = {};
  capName = '';
  capDescription = '';
  value: CellValue | '' = '';
  note = '';
  reason = '';
  private seq = 0;
  private runSeq = 0;

  readonly tables = computed(() => (this.data()?.tables ?? []).filter((t) => t.candidates.length > 0 || t.capabilities.length > 0));
  readonly untypedEntries = computed(() => this.data()?.untyped ?? []);
  /** The open cell as stored now, or undefined while it is empty. */
  readonly current = computed<CompareCell | undefined>(() => {
    const o = this.open();
    return this.tables().flatMap((t) => t.candidates).find((r) => r.id === o?.row.id)?.cells[o?.col.id ?? ''];
  });

  private readonly models = computed(() => this.items().filter((i) => i['kind'] === 'model' && !i['retracted'] && i['effective_check_state'] !== 'rejected'));
  readonly untypedCount = computed(() => this.models().filter((i) => !i['model_type']).length);
  readonly choices = computed(() => {
    const used = new Set(this.tables().flatMap((t) => t.candidates.map((c) => c.ref)));
    const customTypes = this.ws?.customClaimTypes?.() ?? [];
    const activeCustomFindings = this.items().filter(
      (i) =>
        i['kind'] === 'finding' &&
        Boolean(String(i['claim_type'] ?? '').trim()) &&
        !i['retracted'] &&
        i['effective_check_state'] !== 'rejected' &&
        i['check_state'] !== 'rejected',
    );
    const bySlug = new Map<string, Array<{ ref: string; name: string }>>();
    for (const item of activeCustomFindings) {
      const slug = String(item['claim_type'] ?? '').trim().toLowerCase();
      if (!slug) continue;
      const list = bySlug.get(slug) ?? [];
      list.push({ ref: String(item['id']), name: String(item['statement']) });
      bySlug.set(slug, list);
    }
    const configuredSlugs = new Set<string>();
    const customGroups: Array<{ key: string; label: string; options: Array<{ ref: string; name: string }> }> = [];
    for (const ct of customTypes) {
      configuredSlugs.add(ct.slug);
      customGroups.push({ key: `custom:${ct.slug}`, label: ct.label, options: bySlug.get(ct.slug) ?? [] });
    }
    for (const [slug, opts] of bySlug.entries()) {
      if (!configuredSlugs.has(slug)) {
        customGroups.push({ key: `custom:${slug}`, label: formatClaimTypeSlug(slug, customTypes) || slug, options: opts });
      }
    }
    const of = (type: string) => this.models().filter((i) => i['model_type'] === type).map((i) => ({ ref: String(i['id']), name: String(i['statement']) }));
    return [
      ...customGroups,
      { key: 'builtin:method', label: 'Methods', options: this.methods().map((m) => ({ ref: String(m['id']), name: String(m['name']) })) },
      { key: 'builtin:explanation', label: 'Explanations', options: of('explanation') },
      { key: 'builtin:process', label: 'Processes', options: of('process') },
    ].map((g) => ({ ...g, options: g.options.filter((o) => !used.has(o.ref)) })).filter((g) => g.options.length > 0);
  });

  /** Everything that may back a cell; claims first, as only a finding makes it tested. */
  readonly pool = computed<(CellEvidence & { source_id: string })[] | null>(() => {
    const quotes = this.quotes();
    if (!quotes) return null;
    const make = (r: Row, kind: string, text: unknown) => ({
      id: String(r['id']), kind, claim_type: r['claim_type'] ? String(r['claim_type']) : undefined, text: String(text), source_id: String(r['source_id'] ?? ''), source_slug: r['source_slug'] ? String(r['source_slug']) : null,
      page: (r['page'] as number | null) ?? null, result: '', metric: '', dataset: '', setting: '',
    });
    const slugs = new Map(quotes.map((q) => [q['source_id'], q['source_slug']]));
    return [
      ...this.items().filter((i) => EVIDENCE_KINDS.has(String(i['kind'])) && !i['retracted'] && i['check_state'] !== 'rejected')
        .map((i) => make({ ...i, source_slug: slugs.get(i['source_id']) }, String(i['kind']), i['statement'])),
      ...quotes.filter((q) => q['label'] !== 'critique' && q['check_state'] !== 'rejected').map((q) => make(q, 'quote', q['text'])),
    ];
  });

  /** Matches from the candidate's own papers come first. */
  readonly matches = computed(() => {
    const own = new Set(this.open()?.row.source_ids ?? []);
    const used = new Set(this.evidence().map((e) => e.id));
    const words = this.query().toLowerCase().split(/\s+/).filter(Boolean);
    const hits = (this.pool() ?? []).filter((e) => !used.has(e.id) && words.every((w) => `${e.id} ${e.source_slug ?? ''} ${e.text}`.toLowerCase().includes(w)));
    return [...hits.filter((e) => own.has(e.source_id)), ...hits.filter((e) => !own.has(e.source_id))].slice(0, SHOWN_MATCHES);
  });

  constructor() {
    let lastRqId = '';
    effect(() => {
      const id = this.rqId();
      if (id === lastRqId) return;
      lastRqId = id;
      this.lastCellTrigger = null;
      this.runSeq++;
      this.newCapability = {};
      untracked(() => {
        this.busy.set(false);
        this.data.set(null);
        this.open.set(null);
        this.capability.set(null);
        this.pendingAction.set(null);
        this.asking.set('');
        this.picked.set(this.none);
        this.evidence.set([]);
        this.quotes.set(null);
        void this.load(id);
      });
    });

    watchEventsTables(this.events, TABLES, () => {
      const id = this.rqId();
      if (id) void this.load(id);
    });

    let lastEditorTick = 0;
    afterRenderEffect(() => {
      const tick = this.editorScrollTick();
      const el = this.cellEditorEl()?.nativeElement;
      if (!el || tick === lastEditorTick) return;
      lastEditorTick = tick;
      scrollIntoViewRespectingMotion(el, { block: 'nearest' });
      const firstRadio = el.querySelector<HTMLElement>('input[type="radio"]:checked, input[type="radio"]');
      firstRadio?.focus({ preventScroll: true });
    });

    let lastCapTick = 0;
    afterRenderEffect(() => {
      const tick = this.capScrollTick();
      const el = this.capEditorEl()?.nativeElement;
      if (!el || tick === lastCapTick) return;
      lastCapTick = tick;
      scrollIntoViewRespectingMotion(el, { block: 'nearest' });
    });
  }

  private async load(id: string): Promise<void> {
    const seq = ++this.seq;
    try {
      const res = await this.api.client.GET('/api/comparisons/{rq_id}', { params: { path: { rq_id: id } } });
      if (seq !== this.seq) return;
      if (res.data) this.data.set(res.data as unknown as Comparison);
      else this.toast.show(extractError(res.error, 'Could not load the comparison'), 'error');
      if (this.quotes()) await this.loadQuotes();
    } catch {
      if (seq === this.seq) this.toast.show('Could not load the comparison', 'error');
    }
  }

  private quotesSeq = 0;

  private async loadQuotes(): Promise<void> {
    const seq = ++this.quotesSeq;
    try {
      const res = await this.api.client.GET('/api/quotes');
      if (seq !== this.quotesSeq) return;
      if (res.data) this.quotes.set(res.data as Row[]);
      else this.toast.show(extractError(res.error, 'Could not load passages'), 'error');
    } catch {
      if (seq === this.quotesSeq) this.toast.show('Could not load passages', 'error');
    }
  }

  inTable(t: CompareTable, id: string): boolean { return t.capabilities.some((c) => c.id === id); }
  isOpen(r: Candidate, c: Capability): boolean { return this.open()?.row.id === r.id && this.open()?.col.id === c.id; }
  tableTypeLabel(type: string): string {
    return compareTypeLabel(type, this.ws?.customClaimTypes?.());
  }
  evidenceMeta(e: CellEvidence): string {
    return [
      e.kind === 'quote'
        ? 'passage'
        : kindLabel({ kind: e.kind, claim_type: e.claim_type }, this.ws?.customClaimTypes?.()),
      e.source_slug,
      e.page ? `p. ${e.page}` : '',
    ].filter(Boolean).join(' · ');
  }

  /** Rejected cells stay visible, dimmed, unless only approved ones are asked for. */
  shownCell(r: Candidate, c: Capability): CompareCell | undefined {
    return this.checkedOnly() ? counted(r.cells[c.id], true) : r.cells[c.id];
  }

  togglePicked(id: string): void {
    const next = new Set(this.picked());
    if (!next.delete(id)) next.add(id);
    this.picked.set(next);
  }

  async toggleEssential(c: Capability): Promise<void> {
    await this.run(() =>
      this.api.client.PATCH('/api/comparisons/capabilities/{column_id}', {
        params: { path: { column_id: c.id } },
        body: { essential: !c.essential },
      }),
    );
  }

  async copyLink(): Promise<void> {
    await this.toast.copy(`[[compare:${this.rqId()}]]`, 'Copied. Paste it on a line of its own in a note.');
  }

  async suggest(): Promise<void> {
    try {
      const res = await this.api.client.POST('/api/jobs', { body: { cmd: 'propose', text: `compare ${this.rqId()}` } });
      if (res.error) this.toast.show(extractError(res.error, 'Could not start /propose compare'), 'error');
      else this.toast.show('Suggestions appear here as they are found, unchecked.', 'success');
    } catch {
      this.toast.show('Could not start /propose compare', 'error');
    }
  }

  clipOption(text: string, max = 72): string {
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
  }

  private cellSnapshot(): string {
    const ev = this.evidence().map((e) => [e.id, e.result ?? '', e.metric ?? '', e.dataset ?? '', e.setting ?? '']);
    return JSON.stringify({ value: this.value, note: this.note.trim(), ev });
  }

  isCellDirty(): boolean {
    if (!this.open()) return false;
    return this.cellSnapshot() !== this.initialCellSnapshot;
  }

  saveDisabledReason(): string {
    if (!this.value) return 'Choose a value above to save.';
    if (this.evidence().length === 0 && this.value !== 'not_addressed') {
      return 'Add at least one passage or claim to save.';
    }
    return '';
  }

  openCapability(c: Capability): void {
    const apply = () => {
      this.pendingAction.set(null);
      this.open.set(null);
      this.capName = c.name;
      this.capDescription = c.description;
      this.capability.set(c);
      this.capScrollTick.update((n) => n + 1);
    };
    if (this.isCellDirty()) {
      this.pendingAction.set(apply);
      return;
    }
    apply();
  }

  openCell(t: CompareTable, row: Candidate, col: Capability, trigger?: EventTarget | null): void {
    const cur = this.open();
    if (cur && cur.row.id === row.id && cur.col.id === col.id) {
      return;
    }
    const apply = () => {
      const cell = row.cells[col.id];
      this.pendingAction.set(null);
      this.capability.set(null);
      this.asking.set('');
      this.query.set('');
      this.value = cell?.value ?? '';
      this.note = cell?.note ?? '';
      this.evidence.set((cell?.evidence ?? []).map((e) => ({ ...e })));
      this.initialCellSnapshot = this.cellSnapshot();
      if (trigger instanceof HTMLElement) this.lastCellTrigger = trigger;
      this.open.set({ type: t.type, row, col });
      this.editorScrollTick.update((n) => n + 1);
      if (!this.quotes()) void this.loadQuotes();
    };
    if (cur && this.isCellDirty()) {
      this.pendingAction.set(apply);
      this.editorScrollTick.update((n) => n + 1);
      return;
    }
    apply();
  }

  requestCloseCell(): void {
    if (this.isCellDirty()) {
      this.pendingAction.set(() => this.closeCellNow());
      return;
    }
    this.closeCellNow();
  }

  confirmDiscard(): void {
    const fn = this.pendingAction();
    this.pendingAction.set(null);
    fn?.();
  }

  private closeCellNow(): void {
    this.pendingAction.set(null);
    this.open.set(null);
    const prev = this.lastCellTrigger;
    this.lastCellTrigger = null;
    if (prev && prev.isConnected) queueMicrotask(() => prev.focus());
  }

  add(e: CellEvidence): void { this.evidence.update((l) => [...l, { ...e }]); }
  drop(id: string): void { this.evidence.update((l) => l.filter((e) => e.id !== id)); }

  async onPickCandidate(ref: string, selectEl: HTMLSelectElement): Promise<void> {
    if (!ref) return;
    this.selectedCandidate.set('');
    selectEl.value = '';
    await this.addCandidate(ref);
    this.selectedCandidate.set('');
    selectEl.value = '';
  }

  addCandidate(ref: string): Promise<boolean> {
    return this.run(() =>
      this.api.client.POST('/api/comparisons/{rq_id}/candidates', {
        params: { path: { rq_id: this.rqId() } },
        body: { ref },
      }),
    );
  }

  async addCapability(t: CompareTable, suggested?: { name: string; description: string }): Promise<void> {
    const body = { type: t.type, name: suggested?.name ?? (this.newCapability[t.type] || '').trim(), description: suggested?.description ?? '' };
    const ok = await this.run(() =>
      this.api.client.POST('/api/comparisons/{rq_id}/capabilities', {
        params: { path: { rq_id: this.rqId() } },
        body,
      }),
    );
    if (ok && !suggested) this.newCapability[t.type] = '';
  }

  async saveCapability(id: string): Promise<void> {
    const body = { name: this.capName.trim(), description: this.capDescription.trim() };
    if (
      await this.run(() =>
        this.api.client.PATCH('/api/comparisons/capabilities/{column_id}', {
          params: { path: { column_id: id } },
          body,
        }),
      )
    ) {
      this.capability.set(null);
    }
  }

  async remove(id: string): Promise<void> {
    if (
      !(await this.run(() =>
        this.api.client.DELETE('/api/comparisons/entries/{entry_id}', {
          params: { path: { entry_id: id } },
        }),
      ))
    ) {
      return;
    }
    this.pendingAction.set(null);
    this.picked.update((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
    if (this.open()?.row.id === id || this.open()?.col.id === id) this.open.set(null);
    this.capability.set(null);
    this.toast.show('Removed. Add it again to get its cells back.', 'success');
  }

  async saveCell(): Promise<void> {
    const val = this.value;
    if (!this.open() || !val || this.saveDisabledReason()) return;
    const path = this.cellPath();
    const note = this.note.trim();
    const evidence = this.evidence().map(({ id, result, metric, dataset, setting }) => ({ id, result, metric, dataset, setting }));
    if (
      await this.run(() =>
        this.api.client.PUT('/api/comparisons/cells/{row_id}/{column_id}', {
          params: { path },
          body: { value: val, note, evidence },
        }),
      )
    ) {
      this.closeCellNow();
    }
  }

  async check(verdict: 'accept' | 'reject'): Promise<void> {
    if (!this.open()) return;
    const path = this.cellPath();
    const body = { verdict, note: verdict === 'reject' ? this.reason.trim() : '' };
    if (
      await this.run(() =>
        this.api.client.POST('/api/comparisons/cells/{row_id}/{column_id}/check', {
          params: { path },
          body,
        }),
      )
    ) {
      this.closeCellNow();
    }
  }

  async clear(): Promise<void> {
    if (!this.open()) return;
    const path = this.cellPath();
    if (
      await this.run(() =>
        this.api.client.DELETE('/api/comparisons/cells/{row_id}/{column_id}', {
          params: { path },
        }),
      )
    ) {
      this.closeCellNow();
    }
  }

  private cellPath(): { row_id: string; column_id: string } {
    const o = this.open()!;
    return { row_id: o.row.id, column_id: o.col.id };
  }

  /** Every change answers with the whole comparison. */
  private async run(request: () => Promise<{ data?: unknown; error?: unknown }>): Promise<boolean> {
    if (this.busy()) return false;
    const startRq = this.rqId();
    const seq = ++this.runSeq;
    this.busy.set(true);
    try {
      const res = await request();
      if (res.error) { this.toast.show(extractError(res.error, 'Could not save the change'), 'error'); return false; }
      if (this.rqId() !== startRq) return false;
      this.seq++;
      this.data.set(res.data as Comparison);
      return true;
    } catch {
      this.toast.show('Could not save the change', 'error');
      return false;
    } finally {
      if (seq === this.runSeq) this.busy.set(false);
    }
  }
}

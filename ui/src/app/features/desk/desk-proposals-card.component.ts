import { Component, inject, input, output } from '@angular/core';
import { RouterLink } from '@angular/router';
import { CiteModalService } from '../../core/cite-modal.service';
import { diffWords, WordSegment } from '../../core/text-diff';
import { asRecord, asStringList, shortModelName } from '../../core/ui-utils';

export interface DiffEntry {
  key: string;
  label: string;
  before: string;
  after: string;
  wordDiff?: { left: WordSegment[]; right: WordSegment[] };
}

export type ProposalCategoryKey =
  | 'collections'
  | 'inclusion'
  | 'drop'
  | 'link'
  | 'refinement'
  | 'coding'
  | 'other';

export interface ProposalCategoryCount {
  key: ProposalCategoryKey;
  label: string;
  count: number;
}

export const PROPOSAL_CATEGORIES: readonly { key: ProposalCategoryKey; label: string }[] = [
  { key: 'collections', label: 'Collections' },
  { key: 'inclusion', label: 'Review screening' },
  { key: 'other', label: 'Claims & edits' },
  { key: 'link', label: 'Links' },
  { key: 'refinement', label: 'Source fixes' },
  { key: 'coding', label: 'Coding' },
  { key: 'drop', label: 'Deletions' },
];

export const PROPOSAL_CATEGORY_LABELS = Object.fromEntries(
  PROPOSAL_CATEGORIES.map((c) => [c.key, c.label]),
) as Record<ProposalCategoryKey, string>;

const HIDDEN_DIFF_KEYS = new Set([
  'src_item_id',
  'dst_item_id',
  'block_id',
  'group_id',
  'group_index',
  'action',
]);

const FIELD_LABELS: Record<string, string> = {
  statement: 'Statement',
  stance: 'Stance',
  design: 'Design',
  sample_n: 'Sample size',
  scope_text: 'Scope',
  method: 'Method',
  predicts: 'Predicts',
  model_type: 'Type',
  expected_answer: 'Expected answer',
  free_text: 'Notes',
  grade: 'GRADE',
  quote_ids: 'Passages',
  about_work_id: 'Cited work',
  about_source_id: 'Cited source',
  summary: 'Summary',
  main_result: 'Main result',
  read_mode: 'Read mode',
  touches_collections: 'Collections',
  touches_questions: 'Questions',
  decision: 'Decision',
  reason: 'Reason',
  value: 'Value',
  note: 'Note',
  evidence: 'Evidence',
  title: 'Title',
  authors: 'Authors',
  year: 'Year',
  venue: 'Venue',
  doi: 'DOI',
  name: 'Name',
  label: 'Label',
  definition: 'Definition',
  color: 'Color',
  parent_id: 'Parent',
  speaker: 'Speaker',
  new_text: 'Text',
  text: 'Text',
  after: 'Text',
};

export function proposalCategory(p: Record<string, unknown>): ProposalCategoryKey {
  const kind = String(p['kind'] ?? '');
  const ttype = String(p['target_type'] ?? '');
  if (ttype === 'collections') return 'collections';
  if (kind === 'inclusion') return 'inclusion';
  if (kind === 'drop') return 'drop';
  if (kind === 'link') return 'link';
  if (kind === 'refinement') return 'refinement';
  if (ttype === 'code_node' || ttype === 'code_assignment') return 'coding';
  return 'other';
}

export function proposalDisplay(p: Record<string, unknown>): Record<string, unknown> {
  return asRecord(p['display']) ?? {};
}

export function proposalLabel(p: Record<string, unknown>): string {
  return String(p['target_label'] || `${p['target_type'] ?? ''}:${p['target_id'] ?? ''}`);
}

export function proposalBadge(p: Record<string, unknown>): string {
  if (p['malformed']) return 'Malformed';
  const kind = String(p['kind'] ?? '');
  const ttype = String(p['target_type'] ?? '');
  const disp = proposalDisplay(p);
  if (kind === 'link') return disp['action'] === 'unlink' ? 'Remove link' : 'Link';
  if (kind === 'drop') return 'Delete';
  if (kind === 'inclusion') return 'Screening';
  if (kind === 'cluster_label') return 'Theme label';
  if (kind === 'refinement') return disp['mode'] === 'refinement_block' ? 'Text fix' : 'Metadata';
  if (ttype === 'collections') return 'Collections';
  if (ttype === 'compare_cell') return 'Comparison';
  if (ttype === 'profile') return 'Study detail';
  if (ttype === 'card') return 'Paper card';
  if (ttype === 'code_node') return 'Code';
  if (ttype === 'code_assignment') return 'Coding';
  return 'Edit';
}

export function dropButtonLabel(p: Record<string, unknown>): string {
  const disp = proposalDisplay(p);
  const entity = String(disp['entity'] || p['target_type'] || '');
  if (entity === 'code_assignment') return 'Remove code from passage';
  if (entity === 'code_node') return 'Delete code';
  return 'Delete claim';
}

export function dropImpactSummary(p: Record<string, unknown>): string {
  const disp = proposalDisplay(p);
  const deps = asRecord(disp['dependents']) ?? {};
  const parts: string[] = [];
  const synths = Number(deps['syntheses'] ?? 0);
  const models = Number(deps['models'] ?? 0);
  const otherClaims = Number(deps['other_claims'] ?? 0);
  const links = Number(deps['links'] ?? 0);
  const comparisons = Number(deps['comparisons'] ?? 0);
  const assignments = Number(deps['assignments'] ?? 0);
  const children = Number(deps['children'] ?? 0);
  if (synths > 0) parts.push(`${synths} ${synths === 1 ? 'synthesis rests' : 'syntheses rest'} on it`);
  if (models > 0) parts.push(`${models} ${models === 1 ? 'explanation/process rests' : 'explanations/processes rest'} on it`);
  if (otherClaims > 0) parts.push(`${otherClaims} ${otherClaims === 1 ? 'other claim rests' : 'other claims rest'} on it`);
  if (links > 0) parts.push(`${links} ${links === 1 ? 'link' : 'links'}`);
  if (comparisons > 0) parts.push(`${comparisons} ${comparisons === 1 ? 'comparison entry' : 'comparison entries'}`);
  if (assignments > 0) parts.push(`${assignments} ${assignments === 1 ? 'coded passage' : 'coded passages'}`);
  if (children > 0) parts.push(`${children} ${children === 1 ? 'sub-code' : 'sub-codes'}`);
  return parts.join(' · ');
}

export function inclusionVerb(decision: string): string {
  if (decision === 'include') return 'Include';
  if (decision === 'exclude') return 'Exclude';
  if (decision === 'maybe') return 'Mark maybe';
  return decision || 'Screen';
}

export function fieldLabel(key: string): string {
  if (FIELD_LABELS[key]) return FIELD_LABELS[key];
  return key.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
}

export function blockWordDiff(disp: Record<string, unknown>): { left: WordSegment[]; right: WordSegment[] } {
  return diffWords(String(disp['before_text'] ?? ''), String(disp['after_text'] ?? ''));
}

function formatDiffVal(v: unknown): string {
  if (v === null || v === undefined || v === '') return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return v.map((x) => formatDiffVal(x)).filter(Boolean).join(', ');
  return JSON.stringify(v);
}

export function proposalDiffs(p: Record<string, unknown>): DiffEntry[] {
  const before = asRecord(p['before']) ?? {};
  const after = asRecord(p['after']) ?? {};
  const keys = Object.keys(after).filter((k) => !HIDDEN_DIFF_KEYS.has(k));
  if (keys.length === 0) return [];
  const entries: DiffEntry[] = [];
  for (const key of keys) {
    const beforeVal = formatDiffVal(before[key]);
    const afterVal = formatDiffVal(after[key]);
    if (beforeVal === afterVal) continue;
    const entry: DiffEntry = {
      key,
      label: fieldLabel(key),
      before: beforeVal,
      after: afterVal,
    };
    if (beforeVal && afterVal && (beforeVal.length >= 60 || afterVal.length >= 60)) {
      entry.wordDiff = diffWords(beforeVal, afterVal);
    }
    entries.push(entry);
  }
  return entries;
}

export function proposalColSuggestions(p: Record<string, unknown>): Array<{ name: string; path: string; reason: string }> {
  const raw = p['suggestions'];
  if (Array.isArray(raw)) {
    return (raw as Record<string, unknown>[]).map((s) => ({
      name: String(s['name'] ?? ''),
      path: String(s['path'] || s['name'] || ''),
      reason: String(s['reason'] ?? ''),
    })).filter((s) => Boolean(s.name));
  }
  const after = asRecord(p['after']) ?? {};
  const rawAdd = after['add'];
  const add = typeof rawAdd === 'string' ? [rawAdd] : asStringList(rawAdd);
  const reasons = asRecord(after['reasons']) ?? {};
  return add.filter(Boolean).map((name) => ({
    name,
    path: name,
    reason: String(reasons[name] ?? ''),
  }));
}

export function proposalColRemovals(p: Record<string, unknown>): Array<{ name: string; path: string }> {
  const raw = p['removals'];
  if (Array.isArray(raw)) {
    return (raw as Record<string, unknown>[]).map((r) => ({
      name: String(r['name'] ?? ''),
      path: String(r['path'] || r['name'] || ''),
    })).filter((r) => Boolean(r.name));
  }
  const after = asRecord(p['after']) ?? {};
  const rawRem = after['remove'];
  const rem = typeof rawRem === 'string' ? [rawRem] : asStringList(rawRem);
  return rem.filter(Boolean).map((name) => ({ name, path: name }));
}

export function proposalSourceMeta(p: Record<string, unknown>): string {
  return [p['source_venue'], p['source_year']].map((v) => (v ? String(v) : '')).filter(Boolean).join(' · ');
}

export function proposalCurrentCols(p: Record<string, unknown>): string[] {
  return asStringList(p['current_collections']);
}

@Component({
  selector: 'lk-desk-proposals-card',
  standalone: true,
  imports: [RouterLink],
  template: `
    <section class="card" aria-label="Proposed AI changes">
      <div class="row between section-head">
        <h2>Proposed AI changes ({{ proposals().length }})</h2>
        @if (filteredProposals().length > 1) {
          <div class="row">
            @if (filteredSafeApproveProposals().length > 0) {
              <button
                type="button"
                class="primary sm"
                [disabled]="proposalBusy()"
                (click)="approveAllSafe.emit()"
                title="Approve all open non-deletion suggestions in the current view (deletions always require individual confirmation)"
              >
                {{ bulkApproveLabel() }}
              </button>
            }
            <button
              type="button"
              class="ghost sm"
              [disabled]="proposalBusy()"
              (click)="dismissAll.emit()"
            >
              {{ bulkDismissLabel() }}
            </button>
          </div>
        }
      </div>
      <p class="muted section-hint">Pending AI suggestions across your entire workspace — collection assignments, review screening, claim edits, links, and deletions — awaiting your approval.</p>
      @if (proposals().length > 1) {
        <div class="row proposal-filters" role="group" aria-label="Filter proposed AI changes by category">
          <button
            type="button"
            class="pill"
            [class.active]="proposalFilter() === 'all'"
            [attr.aria-pressed]="proposalFilter() === 'all'"
            (click)="filterChange.emit('all')"
          >
            All ({{ proposals().length }})
          </button>
          @for (cat of proposalCategories(); track cat.key) {
            <button
              type="button"
              class="pill"
              [class.active]="proposalFilter() === cat.key"
              [attr.aria-pressed]="proposalFilter() === cat.key"
              (click)="filterChange.emit(cat.key)"
            >
              {{ cat.label }} ({{ cat.count }})
            </button>
          }
        </div>
      }
      <div class="proposal-list">
        @for (p of filteredProposals(); track String(p['id'])) {
          @let disp = proposalDisplay(p);
          @let mode = String(disp['mode'] || '');
          <article class="proposal-item" [class.proposal-danger]="p['kind'] === 'drop'" [class.proposal-malformed]="!!p['malformed']">
            <div class="row between prop-top">
              <div class="row prop-meta">
                <span
                  class="chip"
                  [class.danger-chip]="p['kind'] === 'drop' || (mode === 'link' && disp['action'] === 'unlink')"
                  [class.warn-chip]="!!p['malformed']"
                >
                  {{ proposalBadge(p) }}
                </span>
                @if (p['target_type'] === 'collections' && p['source_slug']) {
                  <a class="prop-target prop-link" [routerLink]="['/sources', String(p['source_slug'])]">
                    {{ p['source_title'] || p['source_slug'] }}
                  </a>
                  @if (proposalSourceMeta(p)) {
                    <span class="muted origin-tag">{{ proposalSourceMeta(p) }}</span>
                  }
                } @else if ((mode === 'edit_item' || (mode === 'drop' && disp['entity'] === 'item')) && disp['item_id']) {
                  <button type="button" class="link-btn prop-target" (click)="citeModal.openItem(String(disp['item_id']))">
                    {{ proposalLabel(p) }}
                  </button>
                } @else if ((mode === 'profile' || mode === 'card' || mode === 'refinement_block' || mode === 'refinement_meta') && disp['source_slug']) {
                  <a class="prop-target prop-link" [routerLink]="['/sources', String(disp['source_slug'])]">
                    {{ proposalLabel(p) }}
                  </a>
                } @else if (mode === 'viz' && disp['viz_slug']) {
                  <button type="button" class="link-btn prop-target" (click)="citeModal.openViz(String(disp['viz_slug']))">
                    {{ disp['viz_title'] || disp['viz_slug'] }}
                  </button>
                } @else if (mode !== 'link' && mode !== 'inclusion' && mode !== 'cluster_label' && mode !== 'code_assignment') {
                  <strong class="prop-target">{{ proposalLabel(p) }}</strong>
                }
                @if (p['origin_model'] || p['origin_actor']) {
                  <span class="muted mono origin-tag">{{ shortModel(String(p['origin_model'] || p['origin_actor'])) }}</span>
                }
              </div>
              <div class="row prop-actions">
                @if (p['malformed']) {
                  <button
                    type="button"
                    class="ghost sm"
                    [disabled]="proposalBusy()"
                    (click)="dismiss.emit(String(p['id']))"
                  >
                    Dismiss
                  </button>
                } @else if (p['kind'] === 'drop') {
                  @if (confirmDropId() === String(p['id'])) {
                    <button
                      type="button"
                      class="danger sm"
                      [disabled]="proposalBusy()"
                      (click)="accept.emit(p)"
                    >
                      Confirm delete
                    </button>
                    <button
                      type="button"
                      class="ghost sm"
                      [disabled]="proposalBusy()"
                      (click)="confirmDropChange.emit('')"
                    >
                      Cancel
                    </button>
                  } @else {
                    <button
                      type="button"
                      class="danger sm"
                      [disabled]="proposalBusy()"
                      (click)="confirmDropChange.emit(String(p['id']))"
                    >
                      {{ dropButtonLabel(p) }}
                    </button>
                    <button
                      type="button"
                      class="ghost sm"
                      [disabled]="proposalBusy()"
                      (click)="dismiss.emit(String(p['id']))"
                    >
                      Dismiss
                    </button>
                  }
                } @else {
                  <button
                    type="button"
                    class="primary sm"
                    [disabled]="proposalBusy() || !canApprove(p)"
                    (click)="accept.emit(p)"
                  >
                    ✓ Approve@if (p['target_type'] === 'collections' && selectedColCount(p) > 0) { ({{ selectedColCount(p) }})}
                  </button>
                  <button
                    type="button"
                    class="ghost sm"
                    [disabled]="proposalBusy()"
                    (click)="dismiss.emit(String(p['id']))"
                  >
                    Dismiss
                  </button>
                }
              </div>
            </div>

            @if (p['malformed']) {
              <div class="alert warn prop-alert">
                This suggestion is unreadable and cannot be approved: {{ p['malformed_reason'] || 'malformed data' }}. You can safely dismiss it.
              </div>
            } @else if (p['target_type'] === 'collections' && (proposalColSuggestions(p).length > 0 || proposalColRemovals(p).length > 0)) {
              <div class="col-prop-box">
                @if (proposalCurrentCols(p).length > 0) {
                  <div class="row col-prop-cur">
                    <span class="muted tiny-lbl">Current:</span>
                    @for (cur of proposalCurrentCols(p); track cur) {
                      <span class="chip">{{ cur }}</span>
                    }
                  </div>
                }
                @if (proposalColSuggestions(p).length > 0) {
                  <div class="col-sugg-list">
                    @for (s of proposalColSuggestions(p); track s.name) {
                      <label class="col-sugg-row" [class.checked]="isColChecked(p, s.name)">
                        <input
                          type="checkbox"
                          [checked]="isColChecked(p, s.name)"
                          (change)="toggleCol.emit({ proposal: p, colName: s.name, checked: $any($event.target).checked })"
                        />
                        <span class="col-sugg-name">{{ s.path }}</span>
                        @if (s.reason) {
                          <span class="muted col-sugg-reason">— {{ s.reason }}</span>
                        }
                      </label>
                    }
                  </div>
                }
                @if (proposalColRemovals(p).length > 0) {
                  <div class="row col-prop-rem">
                    <span class="tiny-lbl danger-text">Remove from:</span>
                    @for (rem of proposalColRemovals(p); track rem.name) {
                      <span class="chip danger-chip">{{ rem.path }}</span>
                    }
                  </div>
                }
              </div>
            } @else if (mode === 'link') {
              <div class="prop-summary">
                <strong>{{ disp['action'] === 'unlink' ? 'Remove link:' : 'Link:' }}</strong>
                <button type="button" class="link-btn inline-claim" (click)="citeModal.openItem(String(disp['subject_id']))">
                  “{{ disp['subject_text'] }}”
                </button>
                <strong class="rel-verb">{{ disp['verb'] }}</strong>
                <button type="button" class="link-btn inline-claim" (click)="citeModal.openItem(String(disp['object_id']))">
                  “{{ disp['object_text'] }}”
                </button>
              </div>
            } @else if (mode === 'inclusion') {
              <div class="prop-summary">
                <strong>{{ inclusionVerb(String(disp['decision'] || '')) }}</strong>
                <a class="prop-link" [routerLink]="['/sources', String(disp['source_slug'] || '')]">“{{ disp['source_title'] }}”</a>
                in review
                <a class="prop-link" [routerLink]="['/reviews', String(disp['review_slug'] || '')]">“{{ disp['review_title'] }}”</a>
                @if (disp['before_decision'] && disp['before_decision'] !== 'undecided') {
                  <span class="muted"> (currently {{ disp['before_decision'] }})</span>
                }
                @if (disp['reason']) {
                  <span class="muted">: {{ disp['reason'] }}</span>
                }
              </div>
            } @else if (mode === 'code_assignment') {
              <div class="prop-summary">
                @if (disp['from_code_id'] !== disp['to_code_id']) {
                  Move the passage
                  @if (disp['quote_text']) {
                    <span class="quote-inline">“{{ disp['quote_text'] }}”</span>
                  }
                  from code <em>{{ disp['from_code_name'] }}</em> to <em>{{ disp['to_code_name'] }}</em>
                } @else {
                  Update note on passage
                  @if (disp['quote_text']) {
                    <span class="quote-inline">“{{ disp['quote_text'] }}”</span>
                  }
                  under code <em>{{ disp['from_code_name'] }}</em>
                }
                @if (disp['source_slug']) {
                  (<a class="prop-link" [routerLink]="['/sources', String(disp['source_slug'])]">{{ disp['source_title'] || disp['source_slug'] }}</a>)
                }
              </div>
              @if (disp['after_note'] !== null && disp['after_note'] !== undefined && disp['after_note'] !== disp['before_note']) {
                <div class="diff-box prop-sub-diff">
                  <div class="diff-row">
                    <span class="diff-key muted">Note</span>
                    <div class="diff-before">{{ disp['before_note'] || '—' }}</div>
                    <span class="diff-arrow" aria-hidden="true">→</span>
                    <div class="diff-after">{{ disp['after_note'] || '—' }}</div>
                  </div>
                </div>
              }
            } @else if (mode === 'viz') {
              <div class="prop-summary">
                Update figure <code class="mono">{{ disp['viz_slug'] }}</code>
                @if (disp['new_title'] && disp['new_title'] !== disp['viz_title']) {
                  → <em>{{ disp['new_title'] }}</em>
                }
                @if (disp['summary']) {
                  <span class="muted"> · {{ disp['summary'] }}</span>
                }
              </div>
            } @else if (mode === 'cluster_label') {
              <div class="prop-summary">
                Rename {{ disp['is_group'] ? 'theme' : 'cluster' }}
                <em>{{ disp['from_label'] }}</em>
                to <em>{{ disp['to_label'] }}</em>
                @if (disp['is_group'] && disp['cluster_title']) {
                  <span class="muted"> (in {{ disp['cluster_title'] }})</span>
                }
              </div>
            } @else if (mode === 'refinement_block') {
              @let wd = blockWordDiff(disp);
              <div class="diff-box">
                <div class="word-diff-line">
                  @for (seg of wd.left; track $index) {
                    @if (seg.kind === 'delete') {
                      <del class="wd-del">{{ seg.text }}</del>
                    } @else {
                      <span>{{ seg.text }}</span>
                    }
                  }
                </div>
                <div class="word-diff-line">
                  @for (seg of wd.right; track $index) {
                    @if (seg.kind === 'insert') {
                      <ins class="wd-ins">{{ seg.text }}</ins>
                    } @else {
                      <span>{{ seg.text }}</span>
                    }
                  }
                </div>
                @if (disp['after_speaker'] && disp['after_speaker'] !== disp['before_speaker']) {
                  <div class="diff-row">
                    <span class="diff-key muted">Speaker</span>
                    <div class="diff-before">{{ disp['before_speaker'] || '—' }}</div>
                    <span class="diff-arrow" aria-hidden="true">→</span>
                    <div class="diff-after">{{ disp['after_speaker'] }}</div>
                  </div>
                }
              </div>
            } @else if (mode === 'profile') {
              <div class="diff-box">
                <div class="diff-row">
                  <span class="diff-key muted">{{ fieldLabel(String(disp['field'] || 'value')) }}</span>
                  <div class="diff-before">{{ disp['before_value'] || '—' }}</div>
                  <span class="diff-arrow" aria-hidden="true">→</span>
                  <div class="diff-after">{{ disp['after_value'] || '—' }}</div>
                </div>
                @if (disp['quote_text']) {
                  <div class="prop-passage muted">
                    “{{ disp['quote_text'] }}”@if (disp['quote_page']) { (p. {{ disp['quote_page'] }})}
                  </div>
                }
              </div>
            } @else if (mode === 'drop') {
              <div class="drop-box">
                @if (disp['entity'] === 'item') {
                  <div>
                    <strong>Delete this {{ disp['owner'] === 'human' ? 'approved ' : '' }}{{ disp['item_kind'] || 'claim' }}</strong>
                    @if (disp['source_slug']) {
                      <span class="muted"> from <a class="prop-link" [routerLink]="['/sources', String(disp['source_slug'])]">{{ disp['source_title'] || disp['source_slug'] }}</a></span>
                    }
                  </div>
                } @else if (disp['entity'] === 'code_node') {
                  <div><strong>Delete code “{{ disp['name'] }}”</strong> from {{ disp['codebook_title'] }}</div>
                } @else if (disp['entity'] === 'code_assignment') {
                  <div>
                    <strong>Remove code “{{ disp['code_name'] }}”</strong> from passage
                    @if (disp['quote_text']) { <span class="quote-inline">“{{ disp['quote_text'] }}”</span> }
                  </div>
                }
                @if (dropImpactSummary(p)) {
                  <div class="drop-impact">{{ dropImpactSummary(p) }}</div>
                }
                @if (confirmDropId() === String(p['id'])) {
                  <div class="alert warn prop-alert">
                    This permanently deletes the record and cannot be undone.
                    @if (dropImpactSummary(p)) {
                      Affected: {{ dropImpactSummary(p) }}.
                    }
                  </div>
                }
              </div>
            } @else if (proposalDiffs(p).length > 0) {
              <div class="diff-box">
                @for (d of proposalDiffs(p); track d.key) {
                  <div class="diff-row">
                    <span class="diff-key muted">{{ d.label }}</span>
                    @if (d.wordDiff) {
                      <div class="diff-before">
                        @for (seg of d.wordDiff.left; track $index) {
                          @if (seg.kind === 'delete') { <del class="wd-del">{{ seg.text }}</del> } @else { <span>{{ seg.text }}</span> }
                        }
                      </div>
                      <span class="diff-arrow" aria-hidden="true">→</span>
                      <div class="diff-after">
                        @for (seg of d.wordDiff.right; track $index) {
                          @if (seg.kind === 'insert') { <ins class="wd-ins">{{ seg.text }}</ins> } @else { <span>{{ seg.text }}</span> }
                        }
                      </div>
                    } @else {
                      <div class="diff-before">{{ d.before || '—' }}</div>
                      <span class="diff-arrow" aria-hidden="true">→</span>
                      <div class="diff-after">{{ d.after || '—' }}</div>
                    }
                  </div>
                }
              </div>
            }

            @if (p['reason'] && p['target_type'] !== 'collections' && mode !== 'inclusion') {
              <p class="prop-reason muted">{{ p['reason'] }}</p>
            }
          </article>
        }
      </div>
    </section>
  `,
  styles: [`
    .section-head { margin-bottom: 0.75rem; gap: 0.5rem 0.75rem; align-items: center; }
    .section-head h2 { margin: 0; }
    .section-head > .row { flex: 0 1 auto; max-width: 100%; margin-left: auto; }
    .section-hint { margin: -0.25rem 0 0.75rem; font-size: 0.85rem; }
    .warn-chip { background: var(--warn-bg); color: var(--warn-fg); border-color: transparent; }
    .danger-chip { background: var(--danger-bg); color: var(--danger-fg); border-color: transparent; }

    .proposal-filters { margin: -0.2rem 0 0.75rem; gap: 0.35rem; }
    .proposal-list { display: flex; flex-direction: column; }
    .proposal-item {
      padding: 0.85rem 0;
      border-top: 1px solid var(--border);
    }
    .proposal-item:first-child { border-top: 0; padding-top: 0.15rem; }
    .prop-top { margin-bottom: 0.45rem; gap: 0.5rem 0.75rem; align-items: flex-start; flex-wrap: nowrap; }
    .prop-meta { flex: 1 1 0; min-width: 0; flex-wrap: wrap; gap: 0.25rem 0.4rem; align-items: baseline; }
    .prop-actions { flex: 0 0 auto; flex-wrap: nowrap; margin-left: auto; }
    .prop-target { font-size: 0.92rem; font-weight: 600; text-align: left; min-width: 0; overflow-wrap: break-word; }
    .prop-link { color: var(--text); text-decoration: none; }
    .prop-link:hover { color: var(--accent); text-decoration: underline; }
    .origin-tag { font-size: 0.76rem; }
    .prop-reason { margin: 0.45rem 0 0; font-size: 0.84rem; }
    .prop-alert { margin-top: 0.45rem; }
    .prop-sub-diff { margin-top: 0.4rem; }
    .prop-summary {
      padding: 0.55rem 0.75rem;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      font-size: 0.86rem;
      line-height: 1.45;
    }
    .inline-claim { font-weight: 500; text-align: left; display: inline; padding: 0; }
    .rel-verb { margin: 0 0.25rem; }
    .quote-inline { font-style: italic; }
    .prop-passage {
      font-size: 0.82rem;
      font-style: italic;
      padding-top: 0.25rem;
      border-top: 1px solid var(--border);
    }
    .drop-box {
      display: flex;
      flex-direction: column;
      gap: 0.35rem;
      padding: 0.6rem 0.75rem;
      background: var(--surface-2);
      border: 1px solid var(--danger-fg);
      border-radius: var(--radius-sm);
      font-size: 0.85rem;
    }
    .drop-impact { color: var(--danger-fg); font-size: 0.82rem; font-weight: 500; }
    .col-prop-rem { gap: 0.3rem; flex-wrap: wrap; align-items: center; padding-top: 0.25rem; border-top: 1px solid var(--border); }
    .word-diff-line {
      padding: 0.25rem 0.45rem;
      border-radius: 4px;
      background: var(--surface);
      border: 1px solid var(--border);
      line-height: 1.45;
      word-break: break-word;
    }
    .wd-del { background: var(--danger-bg); color: var(--danger-fg); text-decoration: line-through; border-radius: 2px; padding: 0 0.12rem; }
    .wd-ins { background: var(--ok-bg); color: var(--ok-fg); text-decoration: none; border-radius: 2px; padding: 0 0.12rem; }
    .col-prop-box {
      display: flex;
      flex-direction: column;
      gap: 0.45rem;
      padding: 0.6rem 0.75rem;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
    }
    .col-prop-cur { gap: 0.3rem; flex-wrap: wrap; align-items: center; }
    .tiny-lbl { font-size: 0.76rem; font-weight: 550; }
    .col-sugg-list { display: flex; flex-direction: column; gap: 0.3rem; }
    .col-sugg-row {
      display: flex;
      align-items: baseline;
      gap: 0.45rem;
      padding: 0.3rem 0.5rem;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border);
      background: var(--surface);
      font-size: 0.84rem;
      cursor: pointer;
    }
    .col-sugg-row.checked { border-color: var(--accent); background: var(--accent-soft); }
    .col-sugg-row input[type="checkbox"] { flex-shrink: 0; }
    .col-sugg-name { font-weight: 600; color: var(--text); flex: 0 1 auto; max-width: 45%; overflow-wrap: break-word; }
    .col-sugg-reason { font-size: 0.8rem; flex: 1 1 0; min-width: 0; overflow-wrap: break-word; }

    .diff-box {
      display: flex;
      flex-direction: column;
      gap: 0.35rem;
      padding: 0.6rem 0.75rem;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      font-size: 0.84rem;
    }
    .diff-row {
      display: grid;
      grid-template-columns: minmax(76px, auto) minmax(0, 1fr) auto minmax(0, 1fr);
      gap: 0.55rem;
      align-items: start;
    }
    .diff-key { font-size: 0.76rem; padding-top: 0.18rem; }
    .diff-before {
      padding: 0.2rem 0.45rem;
      border-radius: 4px;
      background: var(--danger-bg);
      color: var(--danger-fg);
      word-break: break-word;
    }
    .diff-arrow { color: var(--muted); padding-top: 0.18rem; font-weight: 600; }
    .diff-after {
      padding: 0.2rem 0.45rem;
      border-radius: 4px;
      background: var(--ok-bg);
      color: var(--ok-fg);
      word-break: break-word;
    }

    @media (max-width: 720px) {
      .diff-row { grid-template-columns: 1fr; }
      .diff-arrow { display: none; }
    }
    @media (max-width: 640px) {
      .prop-top { flex-wrap: wrap; }
      .prop-meta { flex: 1 1 100%; }
      .col-sugg-row { flex-wrap: wrap; }
      .col-sugg-name { max-width: 100%; }
    }
  `],
})
export class DeskProposalsCardComponent {
  readonly citeModal = inject(CiteModalService);
  readonly String = String;
  readonly shortModel = shortModelName;
  readonly proposalDisplay = proposalDisplay;
  readonly proposalLabel = proposalLabel;
  readonly proposalBadge = proposalBadge;
  readonly dropButtonLabel = dropButtonLabel;
  readonly dropImpactSummary = dropImpactSummary;
  readonly inclusionVerb = inclusionVerb;
  readonly fieldLabel = fieldLabel;
  readonly blockWordDiff = blockWordDiff;
  readonly proposalDiffs = proposalDiffs;
  readonly proposalColSuggestions = proposalColSuggestions;
  readonly proposalColRemovals = proposalColRemovals;
  readonly proposalSourceMeta = proposalSourceMeta;
  readonly proposalCurrentCols = proposalCurrentCols;

  readonly proposals = input<Record<string, unknown>[]>([]);
  readonly proposalFilter = input<string>('all');
  readonly proposalCategories = input<ProposalCategoryCount[]>([]);
  readonly filteredProposals = input<Record<string, unknown>[]>([]);
  readonly filteredSafeApproveProposals = input<Record<string, unknown>[]>([]);
  readonly bulkApproveLabel = input<string>('');
  readonly bulkDismissLabel = input<string>('');
  readonly proposalBusy = input<boolean>(false);
  readonly confirmDropId = input<string>('');
  readonly colProposalUnchecked = input<Record<string, string[]>>({});

  readonly filterChange = output<string>();
  readonly confirmDropChange = output<string>();
  readonly toggleCol = output<{ proposal: Record<string, unknown>; colName: string; checked: boolean }>();
  readonly accept = output<Record<string, unknown>>();
  readonly dismiss = output<string>();
  readonly approveAllSafe = output<void>();
  readonly dismissAll = output<void>();

  isColChecked(p: Record<string, unknown>, colName: string): boolean {
    const pid = String(p['id']);
    const unchecked = this.colProposalUnchecked()[pid] ?? [];
    return !unchecked.includes(colName);
  }

  selectedColCount(p: Record<string, unknown>): number {
    return proposalColSuggestions(p).filter((s) => this.isColChecked(p, s.name)).length;
  }

  canApprove(p: Record<string, unknown>): boolean {
    if (p['malformed']) return false;
    if (p['target_type'] === 'collections') {
      return this.selectedColCount(p) > 0 || proposalColRemovals(p).length > 0;
    }
    return true;
  }
}

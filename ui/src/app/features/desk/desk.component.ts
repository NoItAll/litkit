import { Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { ApiService } from '../../core/api.service';
import { CheckService } from '../../core/check.service';
import { CiteModalService } from '../../core/cite-modal.service';
import { EventsService } from '../../core/events.service';
import { diffWords, WordSegment } from '../../core/text-diff';
import { ToastService } from '../../core/toast.service';
import { extractError, kindLabel, shortModelName } from '../../core/ui-utils';
import { WorkspaceStateService } from '../../core/workspace-state.service';
import { CheckBadgeComponent } from '../../shared/check-badge.component';
import { ModelPickerComponent } from '../../shared/model-picker.component';

const DESK_SSE_TABLES = new Set([
  'proposals',
  'dismissals',
  'sources',
  'source_blocks',
  'source_profile_fields',
  'source_types',
  'source_paper_rqs',
  'item_relations',
  'item_objections',
  'notes',
  'reviews',
  'review_inclusions',
  'source_summaries',
  'items',
  'item_quotes',
  'quotes',
  'collections',
  'source_collections',
  'code_nodes',
  'code_assignments',
  'clusters',
  'compare_rows',
  'compare_columns',
  'compare_cells',
  'compare_evidence',
]);

interface QuestionField {
  name: string;
  label: string;
  description: string;
  multiple: boolean;
  options: Array<{ value: string; label: string; description: string }>;
}

interface DiffEntry {
  key: string;
  label: string;
  before: string;
  after: string;
  wordDiff?: { left: WordSegment[]; right: WordSegment[] };
}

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

@Component({
  selector: 'lk-desk',
  standalone: true,
  imports: [FormsModule, RouterLink, CheckBadgeComponent, ModelPickerComponent],
  template: `
    <div class="page-wrap">
      <header class="page-head row between">
        <div>
          <h1>Desk</h1>
          <p class="subtitle muted">{{ summarySubtitle() }}</p>
        </div>
        <div class="row">
          <a routerLink="/sources" class="btn primary">+ Add Source</a>
        </div>
      </header>

      @if (needsInput()) {
        <section class="card input-card" aria-label="Needs Your Input">
          <div class="row between section-head">
            <h2>Needs Your Input</h2>
            <span class="chip">{{ ws.permissions().length + ws.questions().length }} waiting</span>
          </div>

          @for (p of ws.permissions(); track permId(p)) {
            <div class="input-item">
              <div class="row between input-item-head">
                <div class="stack-xs">
                  <div class="row">
                    <span class="chip warn-chip">Permission</span>
                    <strong>{{ permAction(p) }}</strong>
                    @if (permResource(p)) {
                      <span class="mono muted">{{ permResource(p) }}</span>
                    }
                  </div>
                  @if (permReason(p)) {
                    <p class="muted input-reason">{{ permReason(p) }}</p>
                  }
                </div>
                <div class="row">
                  <button
                    type="button"
                    class="primary sm"
                    [disabled]="busyId() === permId(p)"
                    (click)="replyPerm(p, 'once')"
                  >
                    Allow once
                  </button>
                  <button
                    type="button"
                    class="danger sm"
                    [disabled]="busyId() === permId(p)"
                    (click)="replyPerm(p, 'reject')"
                  >
                    Deny
                  </button>
                </div>
              </div>
              <div class="deny-row">
                <input
                  type="text"
                  class="deny-input"
                  [value]="denyReason(permId(p))"
                  (input)="setDenyReason(permId(p), $any($event.target).value)"
                  placeholder="Optional deny note to agent…"
                  aria-label="Optional deny reason"
                />
              </div>
            </div>
          }

          @for (q of ws.questions(); track questionId(q)) {
            <div class="input-item">
              <div class="row between mb-xs input-item-head">
                <div class="row">
                  <span class="chip accent-chip">Question</span>
                  <strong>{{ questionTitle(q) }}</strong>
                </div>
                <button
                  type="button"
                  class="ghost sm"
                  [disabled]="busyId() === questionId(q)"
                  (click)="dismissQuestion(q)"
                >
                  Dismiss
                </button>
              </div>

              <div class="question-fields">
                @for (f of questionFields(q); track f.name) {
                  <div class="q-field">
                    <div class="q-label">{{ f.label }}</div>
                    @if (f.description) {
                      <div class="muted q-desc">{{ f.description }}</div>
                    }
                    @if (f.options.length > 0) {
                      <div class="row q-options">
                        @for (opt of f.options; track opt.value) {
                          <button
                            type="button"
                            class="pill"
                            [class.active]="isOptionSelected(questionId(q), f.name, opt.value)"
                            [title]="opt.description || opt.label"
                            (click)="toggleOption(questionId(q), f.name, opt.value, f.multiple)"
                          >
                            {{ opt.label }}
                          </button>
                        }
                      </div>
                    }
                    <input
                      type="text"
                      class="q-text-input"
                      [value]="fieldText(questionId(q), f.name)"
                      (input)="setFieldText(questionId(q), f.name, $any($event.target).value)"
                      [placeholder]="f.options.length > 0 ? 'Or type a custom answer…' : 'Type your answer…'"
                      [attr.aria-label]="f.label"
                    />
                  </div>
                }
              </div>

              <div class="row q-actions">
                <button
                  type="button"
                  class="primary sm"
                  [disabled]="busyId() === questionId(q)"
                  (click)="sendQuestionAnswer(q)"
                >
                  Send answer
                </button>
              </div>
            </div>
          }
        </section>
      }

      @if (loadError() || proposalsError()) {
        <div class="alert row between" role="alert">
          <span>{{ loadError() || proposalsError() }}</span>
          <button type="button" class="sm" (click)="loadWorkspaceData()">Try again</button>
        </div>
      }

      @if (!loaded() && !loadError() && !proposalsError()) {
        <div class="empty">Loading…</div>
      } @else if (loaded() && !loadError() && !proposalsError() && sources().length === 0) {
        <section class="card onboarding-card" aria-label="Getting started">
          <h2>Get started with your library</h2>
          <p class="muted section-hint">
            Follow these four steps to build a grounded literature workspace.
            @if (!ws.online()) {
              <span class="offline-hint"> Agent is offline — you can add sources and write notes now, then start the agent when ready to extract.</span>
            }
          </p>
          <ol class="onboarding-steps">
            <li class="onboarding-step row between">
              <div>
                <strong>1. Add papers</strong>
                <div class="muted step-desc">Upload PDFs or interview transcripts into your library.</div>
              </div>
              <a routerLink="/sources" class="btn primary sm">Sources</a>
            </li>
            <li class="onboarding-step row between">
              <div>
                <strong>2. Extract claims</strong>
                <div class="muted step-desc">Open a source and click Extract to pull grounded findings and verbatim quotes.</div>
              </div>
              <a routerLink="/sources" class="btn sm">Open Sources</a>
            </li>
            <li class="onboarding-step row between">
              <div>
                <strong>3. Check &amp; verify</strong>
                <div class="muted step-desc">Review extracted claims side-by-side against their exact passages.</div>
              </div>
              <a routerLink="/knowledge" class="btn sm">Claims</a>
            </li>
            <li class="onboarding-step row between">
              <div>
                <strong>4. Synthesize &amp; export</strong>
                <div class="muted step-desc">Write linked notes, run literature reviews, and export portable Markdown.</div>
              </div>
              <a routerLink="/notes" class="btn sm">Notes</a>
            </li>
          </ol>
        </section>
      } @else if (loaded() && !loadError() && !proposalsError() && checkGroups().length + proposals().length + recent().length + recentSyntheses().length === 0) {
        <div class="empty">
          Nothing is waiting for you. Open a paper in <a routerLink="/sources" class="prop-link">Sources</a> and click <strong>Extract…</strong> to have it read.
        </div>
      }

      @if (checkGroups().length > 0) {
      <section class="card" aria-label="Your work rests on this">
        <h2>Claims to check</h2>
        <p class="muted section-hint">Unchecked, objected, or changed claims that your syntheses, reviews, or notes depend on.</p>
        @for (g of checkGroups(); track String(g['kind']) + g['ref']) {
          <div class="row between check-row">
            <div class="minw0">
              @switch (g['kind']) {
                @case ('changed') { <strong>Your own claims with a new objection or change</strong> }
                @case ('review') { Review <a class="prop-link" [routerLink]="['/reviews', g['ref']]">{{ g['title'] }}</a> }
                @case ('note') { Note <a class="prop-link" [routerLink]="['/notes', g['ref']]">{{ g['title'] }}</a> }
                @default { {{ g['kind'] === 'model' ? 'Explanation or process' : 'Synthesis' }} <button type="button" class="link-btn" (click)="citeModal.openItem(String(g['ref']))">{{ g['title'] }}</button> }
              }
              <div class="muted check-why">{{ groupWhy(g) }}</div>
            </div>
            <button type="button" class="primary sm" (click)="check.open(groupIds(g), groupCheckTitle(g))">Check {{ groupIds(g).length }}</button>
          </div>
        }
      </section>
      }

      @if (proposals().length > 0) {
      <section class="card" aria-label="Suggested changes">
        <div class="row between section-head">
          <h2>Suggested changes ({{ proposals().length }})</h2>
          @if (proposals().length > 1) {
            <div class="row">
              @if (safeApproveProposals().length > 0) {
                <button
                  type="button"
                  class="primary sm"
                  [disabled]="bulkBusy() || Boolean(busyId())"
                  (click)="approveAllSafeProposals()"
                  title="Approve all open non-deletion suggestions (deletions always require individual confirmation)"
                >
                  {{ bulkBusy() ? 'Working…' : 'Approve all safe edits (' + safeApproveProposals().length + ')' }}
                </button>
              }
              <button
                type="button"
                class="ghost sm"
                [disabled]="bulkBusy() || Boolean(busyId())"
                (click)="dismissAllProposals()"
              >
                Dismiss all ({{ proposals().length }})
              </button>
            </div>
          }
        </div>
            <div class="proposal-list">
              @for (p of proposals(); track String(p['id'])) {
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
                          [disabled]="busyId() === String(p['id'])"
                          (click)="dismissProposal(String(p['id']))"
                        >
                          Dismiss
                        </button>
                      } @else if (p['kind'] === 'drop') {
                        @if (confirmDropId() === String(p['id'])) {
                          <button
                            type="button"
                            class="danger sm"
                            [disabled]="busyId() === String(p['id'])"
                            (click)="acceptProposal(p)"
                          >
                            Confirm delete
                          </button>
                          <button
                            type="button"
                            class="ghost sm"
                            [disabled]="busyId() === String(p['id'])"
                            (click)="confirmDropId.set('')"
                          >
                            Cancel
                          </button>
                        } @else {
                          <button
                            type="button"
                            class="danger sm"
                            [disabled]="busyId() === String(p['id'])"
                            (click)="confirmDropId.set(String(p['id']))"
                          >
                            {{ dropButtonLabel(p) }}
                          </button>
                          <button
                            type="button"
                            class="ghost sm"
                            [disabled]="busyId() === String(p['id'])"
                            (click)="dismissProposal(String(p['id']))"
                          >
                            Dismiss
                          </button>
                        }
                      } @else {
                        <button
                          type="button"
                          class="primary sm"
                          [disabled]="busyId() === String(p['id']) || !canApproveProposal(p)"
                          (click)="acceptProposal(p)"
                        >
                          ✓ Approve@if (p['target_type'] === 'collections' && selectedColSuggestions(p).length > 0) { ({{ selectedColSuggestions(p).length }})}
                        </button>
                        <button
                          type="button"
                          class="ghost sm"
                          [disabled]="busyId() === String(p['id'])"
                          (click)="dismissProposal(String(p['id']))"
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
                            <label class="col-sugg-row" [class.checked]="isColSuggestionChecked(p, s.name)">
                              <input
                                type="checkbox"
                                [checked]="isColSuggestionChecked(p, s.name)"
                                (change)="toggleColSuggestion(p, s.name, $any($event.target).checked)"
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
      }

      @if (recentSyntheses().length > 0) {
      <section class="card" aria-label="New from synthesis">
        <div class="row between section-head">
          <h2>New from synthesis</h2>
          <button
            type="button"
            class="primary sm"
            (click)="check.open(recentSynthesisIds(), 'New syntheses')"
          >
            Check {{ recentSynthesisIds().length }}
          </button>
        </div>
        @for (s of recentSyntheses(); track String(s['id'])) {
          <div class="row between check-row">
            <div class="minw0 synth-row-main">
              <div class="row synth-row-head">
                <span class="chip">{{ synthesisKindLabel(s) }}</span>
                <lk-check-badge
                  [state]="String(s['effective_check_state'] || s['check_state'] || 'unchecked')"
                  [retracted]="Boolean(s['retracted'])"
                />
                <button
                  type="button"
                  class="link-btn synth-stmt"
                  (click)="citeModal.openItem(String(s['id']))"
                >
                  {{ s['statement'] }}
                </button>
              </div>
              @if (synthesisSupportText(s); as sup) {
                <div class="muted check-why">{{ sup }}</div>
              }
            </div>
            <button type="button" class="ghost sm" (click)="check.open([String(s['id'])], synthesisKindLabel(s))">Check</button>
          </div>
        }
        @if (recentSynthesesTotal() > 20) {
          <div class="row between check-row synth-overflow">
            <span class="muted">Showing {{ recentSyntheses().length }} of {{ recentSynthesesTotal() }} {{ recentSynthesesOverflowLabel() }}</span>
            <a
              class="btn ghost sm"
              [routerLink]="['/knowledge', 'claims']"
              [queryParams]="recentSynthesesOverflowQuery()"
            >
              View all in Knowledge →
            </a>
          </div>
        }
      </section>
      }

      @if (recent().length > 0) {
      <section class="card" aria-label="New from reading">
        <div class="row between section-head">
          <h2>New from reading</h2>
          <button type="button" class="ghost sm" title="Open 5 random unchecked AI claims beside their source PDF passages for you to spot-check manually (no LLM call; automated /verify spot-checks use the Primary LLM)" (click)="checkSample()">Check five at random</button>
        </div>
        @for (r of recent(); track String(r['slug'])) {
          <div class="row between check-row">
            <a
              class="prop-link minw0"
              [routerLink]="['/knowledge', 'claims']"
              [queryParams]="{ check: 'unchecked', q: String(r['slug']) }"
            >{{ r['title'] }}</a>
            <div class="row nowrap">
              <span class="muted nowrap">{{ readingCounts(r) }}</span>
              <a class="btn ghost sm" [routerLink]="['/sources', r['slug']]">Source</a>
            </div>
          </div>
        }
      </section>
      }

      <section class="card" aria-label="Run a job">
        <h2>Run a job</h2>
          <form class="row launch-row" (ngSubmit)="launchJob()">
            <select [(ngModel)]="jobCmd" name="jobCmd" aria-label="Agent command">
              <option value="read">/read</option>
              <option value="code">/code</option>
              <option value="inbox">/inbox</option>
              <option value="verify">/verify</option>
              <option value="propose">/propose</option>
              <option value="query">/query</option>
              <option value="discuss">/discuss</option>
              <option value="brainstorm">/brainstorm</option>
              <option value="criticize">/criticize</option>
              <option value="counterfactual">/counterfactual</option>
              <option value="devil">/devil</option>
              <option value="lint">/lint</option>
            </select>

            @if (sources().length > 0) {
              <select
                class="paper-pick"
                [value]="quickPaperSlug()"
                aria-label="Quick-pick source"
                (change)="applyPaperPick($any($event.target).value)"
              >
                <option value="">Source…</option>
                @for (src of sources(); track String(src['id'])) {
                  <option [value]="String(src['slug'])">{{ src['slug'] }}</option>
                }
              </select>
            }

            <input
              type="text"
              [(ngModel)]="jobArgs"
              name="jobArgs"
              class="grow"
              placeholder="Arguments (e.g. slug --full, --blind…)"
              aria-label="Job arguments"
            />

            <lk-model-picker [model]="selectedModel()" (modelChange)="selectedModel.set($event)" />

            <button
              type="submit"
              class="primary"
              [disabled]="launching() || !ws.online()"
              [title]="ws.online() ? 'Start background agent job' : 'Agent offline'"
            >
              {{ launching() ? 'Starting…' : 'Start Job' }}
            </button>
          </form>

          <div class="jobs-preview">
            <div class="row between mb-xs">
              <h3>Active &amp; Recent Jobs</h3>
              <button type="button" class="link-btn muted" (click)="ws.openSettings()">
                Open Settings &amp; Jobs →
              </button>
            </div>
            @if (undoError()) {
              <div class="alert warn row between mb-xs" role="alert">
                <span>{{ undoError() }}</span>
                <button type="button" class="ghost sm" (click)="undoError.set('')">Dismiss</button>
              </div>
            }
            @if (previewJobs().length === 0) {
              <div class="empty">No background jobs yet.</div>
            } @else {
              <div class="job-list">
                @for (j of previewJobs(); track String(j['id'])) {
                  <div class="job-row row between">
                    <div class="row grow">
                      <span class="mono job-cmd">/{{ j['cmd'] }}</span>
                      @if (j['args_text']) {
                        <span class="mono muted job-args">{{ j['args_text'] }}</span>
                      }
                      @if (j['status'] === 'running' && liveJobStatus(String(j['id']))) {
                        <span class="muted job-live">· {{ liveJobStatus(String(j['id'])) }}</span>
                      }
                    </div>
                    <div class="row">
                      <span class="chip" [class.running-chip]="j['status'] === 'running'">{{ j['status'] }}</span>
                      @if (j['status'] === 'running') {
                        <button type="button" class="danger sm" (click)="stopJob(String(j['id']))">Stop</button>
                      } @else if (isJobUndone(j)) {
                        <span class="chip">undone</span>
                      } @else if (canUndoJob(j)) {
                        @if (confirmUndoJobId() === String(j['id'])) {
                          <span class="muted undo-confirm-text">Undo everything this job wrote?</span>
                          <button
                            type="button"
                            class="danger sm"
                            [disabled]="undoingJobId() === String(j['id'])"
                            (click)="undoJob(j)"
                          >
                            {{ undoingJobId() === String(j['id']) ? 'Undoing…' : 'Confirm undo' }}
                          </button>
                          <button
                            type="button"
                            class="ghost sm"
                            [disabled]="undoingJobId() === String(j['id'])"
                            (click)="confirmUndoJobId.set('')"
                          >
                            Cancel
                          </button>
                        } @else {
                          <button
                            type="button"
                            class="ghost sm"
                            [disabled]="Boolean(undoingJobId())"
                            (click)="confirmUndoJobId.set(String(j['id']))"
                          >
                            Undo
                          </button>
                        }
                      }
                    </div>
                  </div>
                }
              </div>
            }
          </div>
      </section>
    </div>
  `,
  styles: [`
    .page-head { margin-bottom: 1.25rem; align-items: flex-start; gap: 0.6rem 1rem; }
    .page-head > div:first-child { flex: 1 1 260px; min-width: 0; }
    .page-head > .row { flex-shrink: 0; margin-left: auto; }
    .page-head h1 { margin-bottom: 0.2rem; }
    .subtitle { margin: 0; font-size: 0.9rem; }
    .section-head { margin-bottom: 0.75rem; gap: 0.5rem 0.75rem; align-items: center; }
    .section-head h2 { margin: 0; }
    .section-head > .chip,
    .section-head > button { flex-shrink: 0; margin-left: auto; }
    .section-head > .row { flex: 0 1 auto; max-width: 100%; margin-left: auto; }
    .mb-xs { margin-bottom: 0.45rem; }
    .stack-xs { display: flex; flex-direction: column; gap: 0.25rem; }

    .input-card {
      border-left: 3px solid var(--warn-fg);
      background: var(--surface);
    }
    .input-item {
      padding: 0.75rem 0;
      border-top: 1px solid var(--border);
    }
    .input-item:first-of-type { border-top: 0; padding-top: 0; }
    .input-item-head { flex-wrap: nowrap; align-items: flex-start; gap: 0.5rem 0.75rem; }
    .input-item-head > :first-child { flex: 1 1 0; min-width: 0; }
    .input-item-head > :last-child { flex: 0 0 auto; flex-wrap: nowrap; margin-left: auto; }
    .input-reason { margin: 0.15rem 0 0; font-size: 0.84rem; }
    .alert.between { flex-wrap: nowrap; gap: 0.75rem; }
    .alert.between > span { flex: 1 1 0; min-width: 0; }
    .alert.between > button { flex-shrink: 0; }
    .warn-chip { background: var(--warn-bg); color: var(--warn-fg); border-color: transparent; }
    .danger-chip { background: var(--danger-bg); color: var(--danger-fg); border-color: transparent; }
    .danger-text { color: var(--danger-fg); }
    .accent-chip { background: var(--accent-soft); color: var(--accent); border-color: transparent; }
    .deny-row { margin-top: 0.45rem; }
    .deny-input { width: 100%; max-width: 420px; min-height: 30px; font-size: 0.82rem; }

    .question-fields { display: flex; flex-direction: column; gap: 0.7rem; margin: 0.5rem 0 0.7rem; }
    .q-field { display: flex; flex-direction: column; gap: 0.35rem; }
    .q-label { font-weight: 550; font-size: 0.88rem; }
    .q-desc { font-size: 0.8rem; }
    .q-options { gap: 0.35rem; }
    .q-text-input { max-width: 520px; min-height: 32px; font-size: 0.85rem; }
    .q-actions { justify-content: flex-start; }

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

    .card + .card { margin-top: 1rem; }
    .card h2 { margin: 0 0 0.6rem; }
    .section-hint { margin: -0.25rem 0 0.75rem; font-size: 0.85rem; }
    .offline-hint { font-weight: 500; }
    .onboarding-steps { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; }
    .onboarding-step { padding: 0.65rem 0; border-top: 1px solid var(--border); gap: 1rem; flex-wrap: nowrap; }
    .onboarding-step > div { flex: 1 1 0; min-width: 0; }
    .onboarding-step > .btn { flex-shrink: 0; }
    .onboarding-step:first-child { border-top: 0; padding-top: 0.15rem; }
    .step-desc { font-size: 0.84rem; margin-top: 0.12rem; }
    .undo-confirm-text { font-size: 0.8rem; }
    .check-row { padding: 0.55rem 0; border-top: 1px solid var(--border); gap: 0.75rem 1rem; flex-wrap: nowrap; align-items: center; }
    .check-row > .minw0 { flex: 1 1 0; min-width: 0; overflow-wrap: break-word; }
    .check-row > :last-child { flex: 0 0 auto; flex-wrap: nowrap; margin-left: auto; }
    .check-why { font-size: 0.84rem; }
    .synth-row-main { display: flex; flex-direction: column; gap: 0.22rem; }
    .synth-row-head { align-items: baseline; gap: 0.45rem; flex-wrap: wrap; }
    .synth-stmt { text-align: left; font-weight: 500; overflow-wrap: break-word; }
    .minw0 { min-width: 0; }
    .nowrap { white-space: nowrap; }
    .launch-row { margin-bottom: 1.1rem; }
    .paper-pick { max-width: 185px; }
    .jobs-preview { padding-top: 0.85rem; border-top: 1px solid var(--border); }
    .job-list { display: flex; flex-direction: column; }
    .job-row {
      padding: 0.5rem 0;
      border-top: 1px solid var(--border);
      gap: 0.5rem 0.75rem;
      flex-wrap: nowrap;
      align-items: center;
    }
    .job-row > .grow { flex: 1 1 0; min-width: 0; }
    .job-row > :last-child { flex: 0 0 auto; flex-wrap: nowrap; margin-left: auto; }
    .job-row:first-child { border-top: 0; }
    .job-cmd { font-weight: 600; }
    .job-args { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 360px; }
    .job-live { font-size: 0.8rem; }
    .running-chip { background: var(--accent-soft); color: var(--accent); border-color: transparent; }

    @media (max-width: 720px) {
      .diff-row { grid-template-columns: 1fr; }
      .diff-arrow { display: none; }
    }
    @media (max-width: 640px) {
      .prop-top,
      .input-item-head,
      .check-row,
      .job-row,
      .onboarding-step { flex-wrap: wrap; }
      .prop-meta,
      .input-item-head > :first-child,
      .check-row > .minw0,
      .job-row > .grow,
      .onboarding-step > div { flex: 1 1 100%; }
      .col-sugg-row { flex-wrap: wrap; }
      .col-sugg-name { max-width: 100%; }
      .job-row > :last-child { flex-wrap: wrap; justify-content: flex-end; }
    }
  `],
})
export class DeskComponent {
  private readonly api = inject(ApiService);
  private readonly events = inject(EventsService);
  private readonly toast = inject(ToastService);
  readonly citeModal = inject(CiteModalService);
  readonly ws = inject(WorkspaceStateService);
  readonly String = String;
  readonly Boolean = Boolean;

  readonly proposals = signal<Record<string, unknown>[]>([]);
  readonly checkGroups = signal<Record<string, unknown>[]>([]);
  readonly recent = signal<Record<string, unknown>[]>([]);
  readonly recentSyntheses = signal<Record<string, unknown>[]>([]);
  readonly recentSynthesesTotal = signal(0);
  readonly recentSynthesisIds = computed(() =>
    this.recentSyntheses()
      .map((s) => String(s['id'] ?? '').trim())
      .filter(Boolean),
  );
  readonly recentSynthesesOverflowQuery = computed<Record<string, string>>(() => {
    const items = this.recentSyntheses();
    const kinds = new Set(items.map((s) => String(s['kind'] ?? '')));
    const sharedKind =
      kinds.size === 1 && (kinds.has('synthesized') || kinds.has('model'))
        ? Array.from(kinds)[0]
        : null;
    const allUnchecked =
      items.length > 0 &&
      items.every((s) => String(s['effective_check_state'] || s['check_state'] || 'unchecked') === 'unchecked');
    const query: Record<string, string> = allUnchecked
      ? { check: 'unchecked' }
      : { owner: 'agent', sort: 'check', dir: 'asc' };
    if (sharedKind) query['kind'] = sharedKind;
    return query;
  });
  readonly recentSynthesesOverflowLabel = computed(() => {
    const items = this.recentSyntheses();
    const kinds = new Set(items.map((s) => String(s['kind'] ?? '')));
    const allUnchecked =
      items.length > 0 &&
      items.every((s) => String(s['effective_check_state'] || s['check_state'] || 'unchecked') === 'unchecked');
    if (kinds.size === 1 && kinds.has('synthesized')) {
      return allUnchecked ? 'unchecked syntheses' : 'syntheses to check';
    }
    if (kinds.size === 1 && kinds.has('model')) {
      return 'models to check';
    }
    return 'syntheses & models to check';
  });
  readonly check = inject(CheckService);
  readonly sources = signal<Record<string, unknown>[]>([]);
  readonly jobs = signal<Record<string, unknown>[]>([]);
  readonly launching = signal(false);
  readonly busyId = signal('');
  readonly bulkBusy = signal(false);
  readonly confirmDropId = signal('');
  readonly confirmUndoJobId = signal('');
  readonly undoingJobId = signal('');
  readonly undoneJobIds = signal<Set<string>>(new Set());
  readonly undoError = signal('');
  readonly loaded = signal(false);
  readonly loadError = signal('');
  readonly proposalsError = signal('');
  readonly selectedModel = signal('');
  readonly quickPaperSlug = signal('');

  jobCmd: 'read' | 'code' | 'propose' | 'verify' | 'query' | 'discuss' | 'brainstorm' | 'criticize' | 'counterfactual' | 'devil' | 'inbox' | 'lint' = 'read';
  jobArgs = '';
  rejectReason = '';

  private readonly denyReasons = signal<Record<string, string>>({});
  private readonly qSelections = signal<Record<string, string[]>>({});
  private readonly qTexts = signal<Record<string, string>>({});
  private readonly colProposalUnchecked = signal<Record<string, string[]>>({});
  private readonly jobLiveMap = signal<Record<string, string>>({});
  private lastJobSeq = 0;
  private workspaceSeq = 0;
  private jobsSeq = 0;

  readonly needsInput = computed(() => this.ws.permissions().length > 0 || this.ws.questions().length > 0);

  readonly summarySubtitle = computed(() => {
    const s = this.ws.summary();
    if (!s) return '';
    const sourcesCnt = Number(s['sources'] ?? 0);
    const claims = Number(s['items'] ?? 0);
    const openProps = Number(s['open_proposals'] ?? this.proposals().length);
    const toCheck = Number(s['to_check'] ?? 0);
    const reviews = Number(s['reviews'] ?? 0);
    const newSyn = this.recentSynthesesTotal();
    const parts = [
      `${sourcesCnt} ${sourcesCnt === 1 ? 'source' : 'sources'}`,
      `${claims} ${claims === 1 ? 'claim' : 'claims'}`,
      `${openProps} open ${openProps === 1 ? 'proposal' : 'proposals'}`,
      `${toCheck} to check`,
      ...(newSyn > 0 ? [`${newSyn} new ${newSyn === 1 ? 'synthesis' : 'syntheses'}`] : []),
      `${reviews} ${reviews === 1 ? 'review' : 'reviews'}`,
    ];
    return parts.join(' · ');
  });

  readonly safeApproveProposals = computed(() =>
    this.proposals().filter((p) => !p['malformed'] && p['kind'] !== 'drop' && this.canApproveProposal(p)),
  );

  readonly previewJobs = computed(() => this.jobs().slice(0, 6));

  constructor() {
    // Changes made before this page opened never skip its first load.
    const openedAt = this.events.revision();
    effect(() => {
      const rev = this.events.revision();
      const tables = untracked(() => this.events.lastTables());
      if (rev > openedAt && tables.length > 0 && !tables.some((t) => DESK_SSE_TABLES.has(t))) return;
      void this.loadWorkspaceData();
    });
    effect(() => {
      this.events.jobsRevision();
      void this.loadJobs();
    });
    effect(() => {
      const evWrap = this.events.lastJobEvent();
      if (!evWrap || evWrap.seq === this.lastJobSeq) return;
      this.lastJobSeq = evWrap.seq;
      const ev = evWrap.event;
      const t = String(ev['t'] ?? '');
      let msg = '';
      if (t === 'tool') {
        msg = `${String(ev['tool'] ?? 'tool')} (${String(ev['status'] ?? 'running')})`;
      } else if (t === 'retry') {
        msg = `Retrying… ${String(ev['message'] ?? '')}`.trim();
      } else if (t === 'warn') {
        msg = `⚠ ${String(ev['message'] ?? '')}`;
      } else if (t === 'error') {
        msg = String(ev['message'] ?? 'Error');
      } else if (t === 'delta' || t === 'text') {
        msg = 'Writing…';
      } else if (t === 'done' || t === 'stopped') {
        msg = '';
      }
      if (msg || t === 'done' || t === 'stopped') {
        this.jobLiveMap.update((m) => ({ ...m, [evWrap.job_id]: msg }));
      }
    });
  }

  async loadWorkspaceData(): Promise<void> {
    const seq = ++this.workspaceSeq;
    try {
      const [p, queue, srcs] = await Promise.all([
        this.api.client.GET('/api/proposals', { params: { query: { status: 'open' } } }),
        this.api.client.GET('/api/check/queue'),
        this.api.client.GET('/api/sources', { params: { query: { include_manuscripts: false } } }),
      ]);
      if (seq !== this.workspaceSeq) return;
      if (p.error) {
        this.proposalsError.set(extractError(p.error, 'Could not load suggested changes'));
      } else {
        this.proposalsError.set('');
        if (p.data) this.proposals.set(p.data as Record<string, unknown>[]);
      }
      if (queue.data) {
        const q = queue.data as Record<string, unknown>;
        this.checkGroups.set(Array.isArray(q['groups']) ? (q['groups'] as Record<string, unknown>[]) : []);
        this.recent.set(Array.isArray(q['recent']) ? (q['recent'] as Record<string, unknown>[]) : []);
        const synList = Array.isArray(q['recent_syntheses'])
          ? (q['recent_syntheses'] as Record<string, unknown>[])
          : [];
        this.recentSyntheses.set(synList);
        const rawTotal = Number(q['recent_syntheses_total']);
        this.recentSynthesesTotal.set(
          Number.isFinite(rawTotal) && rawTotal >= synList.length ? rawTotal : synList.length,
        );
      }
      if (srcs.data) this.sources.set(srcs.data as Record<string, unknown>[]);
      if (queue.error || srcs.error) {
        this.loadError.set(extractError(queue.error ?? srcs.error, 'Could not load Desk data'));
      } else {
        this.loadError.set('');
      }
    } catch (err) {
      if (seq !== this.workspaceSeq) return;
      this.loadError.set(extractError(err, 'Could not reach the server'));
    } finally {
      if (seq === this.workspaceSeq) this.loaded.set(true);
    }
  }

  groupIds(g: Record<string, unknown>): string[] { return (g['item_ids'] as string[] | undefined) ?? []; }

  groupCheckTitle(g: Record<string, unknown>): string {
    const kind = String(g['kind'] ?? '');
    const rawTitle = String(g['title'] ?? '').trim();
    const title = rawTitle.length > 80 ? `${rawTitle.slice(0, 79)}…` : rawTitle;
    if (kind === 'changed') return 'Your changed claims';
    if (kind === 'review') return title ? `Review: ${title}` : 'Review claims';
    if (kind === 'note') return title ? `Note: ${title}` : 'Note claims';
    if (kind === 'model') {
      const raw = kindLabel(g);
      const lbl = raw ? raw.charAt(0).toUpperCase() + raw.slice(1) : 'Explanation';
      return title ? `${lbl}: ${title}` : `${lbl} claims`;
    }
    return title ? `Synthesis: ${title}` : 'Synthesis claims';
  }

  groupWhy(g: Record<string, unknown>): string {
    const [objections, expired] = [Number(g['objections'] ?? 0), Number(g['expired'] ?? 0)];
    const unchecked = Math.max(0, this.groupIds(g).length - objections - expired);
    const sourceCount = Number(g['source_count'] ?? 0);
    return [
      objections && `${objections} with an objection`,
      expired && `${expired} changed since the check`,
      unchecked && `${unchecked} unchecked`,
      sourceCount > 1 && `${sourceCount} papers`,
    ].filter(Boolean).join(' · ');
  }

  synthesisKindLabel(s: Record<string, unknown>): string {
    const raw = kindLabel(s);
    return raw ? raw.charAt(0).toUpperCase() + raw.slice(1) : 'Synthesis';
  }

  synthesisSupportText(s: Record<string, unknown>): string {
    const count = Number(s['support_count'] ?? 0);
    if (count <= 0) return '';
    return `based on ${count} ${count === 1 ? 'claim' : 'claims'}`;
  }

  readingCounts(r: Record<string, unknown>): string {
    return ([['aims', 'aim'], ['findings', 'finding'], ['claims', 'other claim'], ['passages', 'passage']] as const)
      .map(([key, word]) => ({ n: Number(r[key] ?? 0), word }))
      .filter((c) => c.n > 0)
      .map((c) => `${c.n} ${c.word}${c.n === 1 ? '' : 's'}`)
      .join(', ');
  }

  async checkSample(): Promise<void> {
    const res = await this.api.client.GET('/api/check/sample');
    if (res.data?.length) void this.check.open(res.data, 'Random spot-check');
    else this.toast.show('No unchecked claims', 'info');
  }

  async loadJobs(): Promise<void> {
    const seq = ++this.jobsSeq;
    const j = await this.api.client.GET('/api/jobs', { params: { query: { limit: 15 } } });
    if (seq !== this.jobsSeq) return;
    if (j.data) this.jobs.set(j.data as Record<string, unknown>[]);
  }

  // --- Permissions ---
  permId(p: Record<string, unknown>): string {
    return String(p['id'] ?? '');
  }

  permAction(p: Record<string, unknown>): string {
    return String(p['action'] ?? p['tool'] ?? p['permission'] ?? 'Permission request');
  }

  permResource(p: Record<string, unknown>): string {
    const multi = p['patterns'] ?? p['resources'];
    if (Array.isArray(multi)) {
      const joined = multi.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).filter(Boolean).join(', ');
      if (joined) return joined;
    } else if (typeof multi === 'string' && multi.trim()) {
      return multi.trim();
    }
    const res = p['resource'] ?? p['path'] ?? p['pattern'] ?? '';
    if (Array.isArray(res)) {
      return res.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).filter(Boolean).join(', ');
    }
    return typeof res === 'string' ? res : res ? JSON.stringify(res) : '';
  }

  permReason(p: Record<string, unknown>): string {
    return String(p['reason'] ?? p['description'] ?? p['title'] ?? '');
  }

  denyReason(pid: string): string {
    return this.denyReasons()[pid] ?? '';
  }

  setDenyReason(pid: string, val: string): void {
    this.denyReasons.update((m) => ({ ...m, [pid]: val }));
  }

  async replyPerm(p: Record<string, unknown>, decision: 'once' | 'reject'): Promise<void> {
    const sid = String(p['sessionID'] ?? p['session_id'] ?? '');
    const pid = this.permId(p);
    if (!sid || !pid) return;
    this.busyId.set(pid);
    try {
      const note = decision === 'reject' ? this.denyReason(pid).trim() : '';
      const res = await this.api.client.POST('/api/agent/permissions/{sid}/{pid}/reply', {
        params: { path: { sid, pid } },
        body: { decision, message: note || null },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Permission reply failed'), 'error');
        return;
      }
      this.toast.show(decision === 'reject' ? 'Permission denied' : 'Permission granted', 'success');
      await this.ws.refreshAgent();
    } finally {
      this.busyId.set('');
    }
  }

  // --- Interactive Agent Questions ---
  questionId(q: Record<string, unknown>): string {
    return String(q['id'] ?? '');
  }

  questionTitle(q: Record<string, unknown>): string {
    return String(q['title'] || q['prompt'] || q['header'] || 'Agent question');
  }

  questionFields(q: Record<string, unknown>): QuestionField[] {
    const raw = (q['fields'] as Record<string, unknown>[] | undefined) ?? [];
    if (raw.length === 0) {
      return [
        {
          name: 'q0',
          label: String(q['question'] || q['description'] || 'Your answer'),
          description: '',
          multiple: false,
          options: [],
        },
      ];
    }
    return raw.map((f, idx) => {
      const name = String(f['name'] || f['id'] || `q${idx}`);
      const label = String(f['label'] || f['question'] || f['title'] || name);
      const description = String(f['description'] || '');
      const ftype = String(f['type'] || '').toLowerCase();
      const multiple = Boolean(f['multiple']) || ftype === 'multiselect' || ftype === 'checkbox' || ftype === 'multi';
      const rawOpts = (f['options'] as unknown[] | undefined) ?? [];
      const options = rawOpts
        .map((o) => {
          if (typeof o === 'string') return { value: o, label: o, description: '' };
          if (o && typeof o === 'object') {
            const obj = o as Record<string, unknown>;
            const val = String(obj['value'] ?? obj['label'] ?? '');
            const lbl = String(obj['label'] ?? obj['value'] ?? '');
            return { value: val, label: lbl, description: String(obj['description'] ?? '') };
          }
          return null;
        })
        .filter((x): x is { value: string; label: string; description: string } => Boolean(x && x.value));
      return { name, label, description, multiple, options };
    });
  }

  private qKey(fid: string, fieldName: string): string {
    return `${fid}::${fieldName}`;
  }

  isOptionSelected(fid: string, fieldName: string, value: string): boolean {
    return (this.qSelections()[this.qKey(fid, fieldName)] ?? []).includes(value);
  }

  toggleOption(fid: string, fieldName: string, value: string, multiple: boolean): void {
    const key = this.qKey(fid, fieldName);
    this.qSelections.update((m) => {
      const cur = m[key] ?? [];
      if (multiple) {
        const next = cur.includes(value) ? cur.filter((v) => v !== value) : [...cur, value];
        return { ...m, [key]: next };
      }
      const next = cur.includes(value) ? [] : [value];
      return { ...m, [key]: next };
    });
  }

  fieldText(fid: string, fieldName: string): string {
    return this.qTexts()[this.qKey(fid, fieldName)] ?? '';
  }

  setFieldText(fid: string, fieldName: string, val: string): void {
    const key = this.qKey(fid, fieldName);
    this.qTexts.update((m) => ({ ...m, [key]: val }));
  }

  async sendQuestionAnswer(q: Record<string, unknown>): Promise<void> {
    const sid = String(q['sessionID'] ?? q['session_id'] ?? '');
    const fid = this.questionId(q);
    if (!sid || !fid) return;
    const fields = this.questionFields(q);
    const answer: Record<string, unknown> = {};
    for (const f of fields) {
      const key = this.qKey(fid, f.name);
      const picks = this.qSelections()[key] ?? [];
      const custom = (this.qTexts()[key] ?? '').trim();
      if (f.multiple) {
        const combined = custom ? [...picks, custom] : [...picks];
        answer[f.name] = combined;
      } else {
        answer[f.name] = custom || picks[0] || '';
      }
    }
    this.busyId.set(fid);
    try {
      const res = await this.api.client.POST('/api/agent/questions/{sid}/{fid}/reply', {
        params: { path: { sid, fid } },
        body: { answer, message: '' },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not send answer'), 'error');
        return;
      }
      this.toast.show('Answer sent to agent', 'success');
      await this.ws.refreshAgent();
    } finally {
      this.busyId.set('');
    }
  }

  async dismissQuestion(q: Record<string, unknown>): Promise<void> {
    const sid = String(q['sessionID'] ?? q['session_id'] ?? '');
    const fid = this.questionId(q);
    if (!sid || !fid) return;
    this.busyId.set(fid);
    try {
      const res = await this.api.client.DELETE('/api/agent/questions/{sid}/{fid}', {
        params: { path: { sid, fid } },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not dismiss question'), 'error');
        return;
      }
      this.toast.show('Question dismissed', 'info');
      await this.ws.refreshAgent();
    } finally {
      this.busyId.set('');
    }
  }

  // --- Proposals ---
  proposalDisplay(p: Record<string, unknown>): Record<string, unknown> {
    return this.asObject(p['display']);
  }

  proposalLabel(p: Record<string, unknown>): string {
    return String(p['target_label'] || `${p['target_type'] ?? ''}:${p['target_id'] ?? ''}`);
  }

  proposalBadge(p: Record<string, unknown>): string {
    if (p['malformed']) return 'Malformed';
    const kind = String(p['kind'] ?? '');
    const ttype = String(p['target_type'] ?? '');
    const disp = this.proposalDisplay(p);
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

  dropButtonLabel(p: Record<string, unknown>): string {
    const disp = this.proposalDisplay(p);
    const entity = String(disp['entity'] || p['target_type'] || '');
    if (entity === 'code_assignment') return 'Remove code from passage';
    if (entity === 'code_node') return 'Delete code';
    return 'Delete claim';
  }

  dropImpactSummary(p: Record<string, unknown>): string {
    const disp = this.proposalDisplay(p);
    const deps = this.asObject(disp['dependents']);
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

  inclusionVerb(decision: string): string {
    if (decision === 'include') return 'Include';
    if (decision === 'exclude') return 'Exclude';
    if (decision === 'maybe') return 'Mark maybe';
    return decision || 'Screen';
  }

  fieldLabel(key: string): string {
    if (FIELD_LABELS[key]) return FIELD_LABELS[key];
    return key.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
  }

  blockWordDiff(disp: Record<string, unknown>): { left: WordSegment[]; right: WordSegment[] } {
    return diffWords(String(disp['before_text'] ?? ''), String(disp['after_text'] ?? ''));
  }

  proposalDiffs(p: Record<string, unknown>): DiffEntry[] {
    const before = this.asObject(p['before']);
    const after = this.asObject(p['after']);
    const keys = Object.keys(after).filter((k) => !HIDDEN_DIFF_KEYS.has(k));
    if (keys.length === 0) return [];
    const entries: DiffEntry[] = [];
    for (const key of keys) {
      const beforeVal = this.formatVal(before[key]);
      const afterVal = this.formatVal(after[key]);
      if (beforeVal === afterVal) continue;
      const entry: DiffEntry = {
        key,
        label: this.fieldLabel(key),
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

  private asObject(val: unknown): Record<string, unknown> {
    if (!val || typeof val !== 'object' || Array.isArray(val)) return {};
    return val as Record<string, unknown>;
  }

  private formatVal(v: unknown): string {
    if (v === null || v === undefined || v === '') return '';
    if (typeof v === 'string') return v;
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    if (Array.isArray(v)) return v.map((x) => this.formatVal(x)).filter(Boolean).join(', ');
    return JSON.stringify(v);
  }

  proposalColSuggestions(p: Record<string, unknown>): Array<{ name: string; path: string; reason: string }> {
    const raw = p['suggestions'];
    if (Array.isArray(raw)) {
      return (raw as Record<string, unknown>[]).map((s) => ({
        name: String(s['name'] ?? ''),
        path: String(s['path'] || s['name'] || ''),
        reason: String(s['reason'] ?? ''),
      })).filter((s) => Boolean(s.name));
    }
    const after = this.asObject(p['after']);
    const rawAdd = after['add'];
    const add = typeof rawAdd === 'string' ? [rawAdd] : Array.isArray(rawAdd) ? (rawAdd as unknown[]).map(String) : [];
    const reasons = this.asObject(after['reasons']);
    return add.filter(Boolean).map((name) => ({
      name,
      path: name,
      reason: String(reasons[name] ?? ''),
    }));
  }

  proposalColRemovals(p: Record<string, unknown>): Array<{ name: string; path: string }> {
    const raw = p['removals'];
    if (Array.isArray(raw)) {
      return (raw as Record<string, unknown>[]).map((r) => ({
        name: String(r['name'] ?? ''),
        path: String(r['path'] || r['name'] || ''),
      })).filter((r) => Boolean(r.name));
    }
    const after = this.asObject(p['after']);
    const rawRem = after['remove'];
    const rem = typeof rawRem === 'string' ? [rawRem] : Array.isArray(rawRem) ? (rawRem as unknown[]).map(String) : [];
    return rem.filter(Boolean).map((name) => ({ name, path: name }));
  }

  canApproveProposal(p: Record<string, unknown>): boolean {
    if (p['malformed']) return false;
    if (p['target_type'] === 'collections') {
      return this.selectedColSuggestions(p).length > 0 || this.proposalColRemovals(p).length > 0;
    }
    return true;
  }

  proposalSourceMeta(p: Record<string, unknown>): string {
    return [p['source_venue'], p['source_year']].map((v) => (v ? String(v) : '')).filter(Boolean).join(' · ');
  }

  proposalCurrentCols(p: Record<string, unknown>): string[] {
    const raw = p['current_collections'];
    return Array.isArray(raw) ? raw.map(String) : [];
  }

  isColSuggestionChecked(p: Record<string, unknown>, colName: string): boolean {
    const pid = String(p['id']);
    const unchecked = this.colProposalUnchecked()[pid] ?? [];
    return !unchecked.includes(colName);
  }

  toggleColSuggestion(p: Record<string, unknown>, colName: string, checked: boolean): void {
    const pid = String(p['id']);
    this.colProposalUnchecked.update((m) => {
      const cur = m[pid] ?? [];
      const next = checked ? cur.filter((x) => x !== colName) : (cur.includes(colName) ? cur : [...cur, colName]);
      return { ...m, [pid]: next };
    });
  }

  selectedColSuggestions(p: Record<string, unknown>): string[] {
    return this.proposalColSuggestions(p)
      .map((s) => s.name)
      .filter((name) => this.isColSuggestionChecked(p, name));
  }

  async acceptProposal(p: Record<string, unknown>): Promise<void> {
    const id = String(p['id']);
    this.busyId.set(id);
    try {
      const isCol = p['target_type'] === 'collections';
      const isDrop = p['kind'] === 'drop';
      const body = isCol ? { collections: this.selectedColSuggestions(p) } : undefined;
      const res = await this.api.client.POST('/api/proposals/{proposal_id}/accept', {
        params: { path: { proposal_id: id } },
        ...(body ? { body } : {}),
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Approve failed'), 'error');
        return;
      }
      if (this.confirmDropId() === id) this.confirmDropId.set('');
      this.toast.show(isCol ? 'Collections updated' : isDrop ? 'Deleted' : 'Proposal approved', 'success');
      await Promise.all([this.loadWorkspaceData(), this.ws.refresh()]);
    } finally {
      this.busyId.set('');
    }
  }

  async dismissProposal(id: string): Promise<void> {
    this.busyId.set(id);
    try {
      const res = await this.api.client.POST('/api/proposals/{proposal_id}/dismiss', {
        params: { path: { proposal_id: id } },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Dismiss failed'), 'error');
        return;
      }
      if (this.confirmDropId() === id) this.confirmDropId.set('');
      this.toast.show('Proposal dismissed', 'info');
      await Promise.all([this.loadWorkspaceData(), this.ws.refresh()]);
    } finally {
      this.busyId.set('');
    }
  }

  async approveAllSafeProposals(): Promise<void> {
    const batch = this.safeApproveProposals();
    if (batch.length === 0 || this.bulkBusy()) return;
    this.bulkBusy.set(true);
    let ok = 0;
    let failed = 0;
    try {
      for (const p of batch) {
        const id = String(p['id']);
        const isCol = p['target_type'] === 'collections';
        const body = isCol ? { collections: this.selectedColSuggestions(p) } : undefined;
        const res = await this.api.client.POST('/api/proposals/{proposal_id}/accept', {
          params: { path: { proposal_id: id } },
          ...(body ? { body } : {}),
        });
        if (res.error) failed += 1;
        else ok += 1;
      }
      if (failed === 0) {
        this.toast.show(`Approved ${ok} ${ok === 1 ? 'suggestion' : 'suggestions'}`, 'success');
      } else {
        this.toast.show(`Approved ${ok}, failed ${failed}`, ok > 0 ? 'info' : 'error');
      }
      await Promise.all([this.loadWorkspaceData(), this.ws.refresh()]);
    } finally {
      this.bulkBusy.set(false);
    }
  }

  async dismissAllProposals(): Promise<void> {
    const batch = this.proposals();
    if (batch.length === 0 || this.bulkBusy()) return;
    this.bulkBusy.set(true);
    let ok = 0;
    let failed = 0;
    try {
      for (const p of batch) {
        const id = String(p['id']);
        const res = await this.api.client.POST('/api/proposals/{proposal_id}/dismiss', {
          params: { path: { proposal_id: id } },
        });
        if (res.error) failed += 1;
        else ok += 1;
      }
      this.confirmDropId.set('');
      if (failed === 0) {
        this.toast.show(`Dismissed ${ok} ${ok === 1 ? 'suggestion' : 'suggestions'}`, 'info');
      } else {
        this.toast.show(`Dismissed ${ok}, failed ${failed}`, 'error');
      }
      await Promise.all([this.loadWorkspaceData(), this.ws.refresh()]);
    } finally {
      this.bulkBusy.set(false);
    }
  }

  // --- Job Undo ---
  isJobUndone(j: Record<string, unknown>): boolean {
    return Boolean(j['undone']) || this.undoneJobIds().has(String(j['id'] ?? ''));
  }

  canUndoJob(j: Record<string, unknown>): boolean {
    if (String(j['status'] ?? '') === 'running') return false;
    if (this.isJobUndone(j)) return false;
    const sid = String(j['session_id'] ?? '').trim();
    if (!sid) return false;
    if (j['open_revisions'] !== undefined && Number(j['open_revisions']) <= 0) return false;
    return true;
  }

  formatUndoError(raw: string): string {
    const clean = (raw || '').trim();
    if (/^Cannot undo:\s*human revision #\d+ modified\s+/i.test(clean)) {
      return 'You edited or approved work from this job, so it can no longer be undone as a whole.';
    }
    return clean || 'Could not undo this job because later changes depend on it.';
  }

  async undoJob(j: Record<string, unknown>): Promise<void> {
    const jid = String(j['id'] ?? '');
    const sid = String(j['session_id'] ?? '').trim();
    if (!jid || !sid || this.undoingJobId()) return;
    this.undoingJobId.set(jid);
    this.undoError.set('');
    try {
      const res = await this.api.client.POST('/api/undo', {
        body: { session_ids: [sid] },
      });
      if (res.error) {
        const msg = this.formatUndoError(extractError(res.error, 'Undo refused'));
        this.undoError.set(msg);
        this.confirmUndoJobId.set('');
        this.toast.show(msg, 'error');
        return;
      }
      const undone = (res.data?.['undone_revisions'] as unknown[] | undefined)?.length ?? 0;
      this.confirmUndoJobId.set('');
      this.undoneJobIds.update((prev) => new Set([...prev, jid]));
      this.toast.show(
        undone > 0 ? `Undid ${undone} recorded ${undone === 1 ? 'change' : 'changes'}` : 'Job changes undone',
        'success',
      );
      await Promise.all([this.loadJobs(), this.loadWorkspaceData(), this.ws.refresh()]);
    } finally {
      this.undoingJobId.set('');
    }
  }

  // --- Spot-Check 5 ---
  applyPaperPick(slug: string): void {
    this.quickPaperSlug.set(slug);
    if (!slug) return;
    const cur = this.jobArgs.trim();
    if (!cur) {
      this.jobArgs = slug;
    } else if (!cur.split(/\s+/).includes(slug)) {
      this.jobArgs = `${cur} ${slug}`;
    }
  }

  async launchJob(): Promise<void> {
    if (this.launching() || !this.ws.online()) return;
    this.launching.set(true);
    try {
      const res = await this.api.client.POST('/api/jobs', {
        body: {
          cmd: this.jobCmd,
          text: this.jobArgs.trim(),
          model: this.selectedModel() || null,
        },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Failed to start job'), 'error');
        return;
      }
      this.toast.show(`Started /${this.jobCmd}`, 'success');
      this.jobArgs = '';
      this.quickPaperSlug.set('');
      await this.loadJobs();
    } finally {
      this.launching.set(false);
    }
  }

  async stopJob(id: string): Promise<void> {
    const res = await this.api.client.POST('/api/jobs/{job_id}/stop', {
      params: { path: { job_id: id } },
    });
    if (res.error) {
      this.toast.show(extractError(res.error, 'Stop failed'), 'error');
      return;
    }
    this.toast.show('Job stopped', 'info');
    await this.loadJobs();
  }

  liveJobStatus(id: string): string {
    return this.jobLiveMap()[id] ?? '';
  }

  readonly shortModel = shortModelName;
}

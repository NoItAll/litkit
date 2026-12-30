import { Component, inject, input } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { FileDropDirective } from '../../shared/file-drop.directive';
import { GradingStore } from './grading.store';

@Component({
  selector: 'lk-grading-citations-tab',
  standalone: true,
  imports: [FormsModule, FileDropDirective],
  template: `
    @let ms = manuscript();
    <div class="panel-scroll stack">
      @if (!ms['has_body']) {
        <div class="empty">
          Upload a manuscript file first to scan citations and selectively verify them against your Research library.
        </div>
      } @else {
        <div class="row between">
          <div class="row">
            <span class="chip">{{ store.citationSummary()['style'] === 'numbered' ? 'Numbered [1]' : 'Author–Year' }}</span>
            <span class="muted tiny-note">
              {{ store.citationSummary()['total_occurrences'] || 0 }} occurrences ·
              {{ store.citationSummary()['in_library_refs'] || 0 }}/{{ store.citationSummary()['unique_refs'] || 0 }} refs in library
            </span>
          </div>
          <div class="row">
            <button
              type="button"
              class="sm"
              [disabled]="!store.ws.online() || store.citBusy() || store.scanVerifyBusy()"
              (click)="store.scanAndVerifyCitations()"
            >
              {{ store.scanVerifyBusy() ? 'Scanning…' : 'Scan & verify citations' }}
            </button>
            <button type="button" class="ghost sm" [disabled]="store.citBusy()" (click)="store.rematchCitations()">Rematch</button>
            <button type="button" class="ghost sm" [disabled]="store.citBusy()" (click)="store.scanCitations()">Rescan</button>
          </div>
        </div>

        <section class="sub-card">
          <div class="row between mb-xs">
            <h3 class="mb-0">Selective Verification</h3>
            <span class="muted tiny-note">{{ store.selectedVerifiableIds().length }} selected</span>
          </div>
          <div class="row preset-row">
            <button type="button" class="pill" title="Select 10 stratified citations to verify with the Secondary LLM (or verifier override)" (click)="store.applyCitationPreset('spot_check', 10)">Spot-check 10</button>
            <button type="button" class="pill" (click)="store.applyCitationPreset('high_risk', 15)">High-risk (numbers/quotes)</button>
            <button type="button" class="pill" (click)="store.applyCitationPreset('core_refs', 15)">Core refs</button>
            <button type="button" class="pill" (click)="store.applyCitationPreset('all_in_library', 50)">All in library</button>
            @if (store.citationSections().length > 0) {
              <select class="sm-select" [ngModel]="store.presetSection()" (ngModelChange)="store.onSelectPresetSection($event)" name="pSec" aria-label="Select by section">
                <option value="">By section…</option>
                @for (sec of store.citationSections(); track sec) {
                  <option [value]="sec">{{ sec }}</option>
                }
              </select>
            }
          </div>
          <div class="row between mt-xs">
            <button type="button" class="ghost sm" [disabled]="store.selectedVerifiableIds().length === 0" (click)="store.clearSelectedCitations()">Clear selection</button>
            <button
              type="button"
              class="primary sm"
              [disabled]="!store.ws.online() || store.verifyingCitations() || store.selectedVerifiableIds().length === 0"
              [title]="store.selectedVerifiableIds().length === 0 ? 'Select at least one citation whose paper is in your Research library' : 'Verify selected in-library citations against their source PDFs'"
              (click)="store.verifySelectedCitations()"
            >
              Verify selected ({{ store.selectedVerifiableIds().length }})
            </button>
          </div>
        </section>

        @if (Number(store.citationSummary()['missing_library_refs'] || 0) > 0) {
          <section
            class="sub-card cit-drop-bar row between"
            lkFileDrop
            [disabled]="store.citUploadingPapers()"
            [class.drag-over]="store.citDragOver()"
            (dragOverChange)="store.citDragOver.set($event)"
            (filesDropped)="store.uploadMissingPapersBatch($event)"
          >
            <div class="row grow">
              <label class="btn sm" [class.disabled]="store.citUploadingPapers()">
                {{ store.citUploadingPapers() ? 'Uploading…' : '+ Upload cited PDFs' }}
                <input
                  type="file"
                  multiple
                  accept=".pdf"
                  class="sr-only"
                  [disabled]="store.citUploadingPapers()"
                  (change)="store.onCitBatchUpload($event)"
                />
              </label>
              <span class="muted tiny-note" aria-live="polite">
                {{ store.citUploadingPapers() ? (store.citUploadStatus() || 'Uploading & rematching…') : 'Drop cited PDFs here to add to Research library & rematch (' + store.citationSummary()['missing_library_refs'] + ' missing)' }}
              </span>
            </div>
          </section>
        }

        <div class="row between">
          <div class="seg" role="tablist">
            <button type="button" [class.active]="store.citView() === 'refs'" (click)="store.citView.set('refs')">
              References ({{ store.citationRefs().length }})
            </button>
            <button type="button" [class.active]="store.citView() === 'occurrences'" (click)="store.citView.set('occurrences')">
              Occurrences ({{ store.citationOccurrences().length }})
            </button>
            <button type="button" [class.active]="store.citView() === 'anomalies'" (click)="store.citView.set('anomalies')">
              Anomalies ({{ store.citationAnomalies().length }})
            </button>
          </div>
          <input
            type="search"
            [value]="store.citFilter()"
            (input)="store.citFilter.set($any($event.target).value)"
            class="cit-search"
            placeholder="Filter…"
            aria-label="Filter citations"
          />
        </div>

        @if (store.citView() === 'refs') {
          @if (store.filteredCitationRefs().length === 0) {
            <div class="empty">No citations detected. Click <strong>Rescan</strong> if you updated the document.</div>
          } @else {
            <div class="stack-xs">
              @for (r of store.filteredCitationRefs(); track String(r['ref_key'])) {
                <article class="cit-card">
                  <div class="row between">
                    <label
                      class="row cit-check-lbl"
                      [class.cit-check-disabled]="!store.isRefVerifiable(r)"
                      [title]="store.isRefVerifiable(r) ? 'Select all occurrences of this reference to verify' : 'Not in library — upload the cited PDF first to verify'"
                    >
                      <input
                        type="checkbox"
                        [disabled]="!store.isRefVerifiable(r)"
                        [checked]="store.isRefVerifiable(r) && store.isRefSelected(r)"
                        [indeterminate]="store.isRefVerifiable(r) && store.isRefIndeterminate(r)"
                        [title]="store.isRefVerifiable(r) ? 'Select all occurrences of this reference to verify' : 'Not in library — upload the cited PDF first to verify'"
                        (change)="store.toggleRefSelection(r, $any($event.target).checked)"
                      />
                      <strong class="mono">{{ r['ref_key'] }}</strong>
                      <span class="chip">×{{ r['count'] }}</span>
                      @if (r['has_numbers']) { <span class="chip warn-chip">numbers</span> }
                      @if (r['has_quote']) { <span class="chip">quote</span> }
                    </label>
                    @if (r['matched_source_id']) {
                      <button type="button" class="link-btn tiny-link" (click)="store.cite.openSource(String(r['matched_slug'] || r['matched_source_id']))">
                        ✓ In library →
                      </button>
                    } @else {
                      <label class="btn ghost sm upload-ref-btn">
                        + Upload PDF to Library
                        <input type="file" accept=".pdf" class="sr-only" (change)="store.uploadMissingPaper($event, r)" />
                      </label>
                    }
                  </div>
                  @if (r['matched_title']) {
                    <div class="muted tiny-meta">Matched paper: {{ r['matched_title'] }}</div>
                  }
                  @if (r['ref_text']) {
                    <div class="muted tiny-note">{{ r['ref_text'] }}</div>
                  }
                  <div class="muted tiny-meta">
                    {{ r['verified_count'] }}/{{ r['count'] }} verified
                    @if (Number(r['issue_count'] || 0) > 0) {
                      · <span class="danger-text">{{ r['issue_count'] }} issue(s)</span>
                    }
                  </div>
                </article>
              }
            </div>
          }
        } @else if (store.citView() === 'occurrences') {
          <div class="stack-xs">
            @for (o of store.filteredCitationOccurrences(); track String(o['id'])) {
              <article class="cit-card">
                <div class="row between">
                  <div class="row cit-check-lbl">
                    <label
                      class="row cit-check-lbl"
                      [class.cit-check-disabled]="!store.isOccVerifiable(o)"
                      [title]="store.isOccVerifiable(o) ? 'Select occurrence to verify' : 'Not in library — upload the cited PDF first to verify'"
                    >
                      <input
                        type="checkbox"
                        [disabled]="!store.isOccVerifiable(o)"
                        [checked]="store.isOccVerifiable(o) && store.selectedCitationIds().has(String(o['id']))"
                        [title]="store.isOccVerifiable(o) ? 'Select occurrence to verify' : 'Not in library — upload the cited PDF first to verify'"
                        (change)="store.toggleCitationId(String(o['id']), $any($event.target).checked)"
                      />
                      <strong class="mono">{{ o['ref_key'] }}</strong>
                    </label>
                    @if (o['page'] || o['line_no']) {
                      <button
                        type="button"
                        class="link-btn mono tiny-link"
                        (click)="store.jumpToLocation(String(ms['id']), o['page'], o['line_no'], o['citing_text'])"
                      >
                        {{ o['page'] ? store.formatDocPage(ms, Number(o['page'])) : 'l. ' + o['line_no'] }}
                      </button>
                    }
                    @if (o['section']) { <span class="muted tiny-meta">{{ o['section'] }}</span> }
                  </div>
                  <div class="row">
                    @if (!store.isOccVerifiable(o)) {
                      <span class="chip muted">Not in library</span>
                    }
                    @if (store.isCitationMismatchActive(o)) {
                      <span class="chip danger-chip">Quote mismatch</span>
                      <button
                        type="button"
                        class="ghost sm"
                        [disabled]="store.dismissingMismatchId() === String(o['id'])"
                        (click)="store.dismissQuoteMismatch(o)"
                      >
                        {{ store.dismissingMismatchId() === String(o['id']) ? 'Clearing…' : 'Dismiss warning' }}
                      </button>
                    } @else if (o['quote_match'] === 'exact') {
                      <span class="chip ok-chip">Quote exact</span>
                    }
                    @if (o['finding_verdict']) {
                      <span class="chip" [class.ok-chip]="o['finding_verdict'] === 'supported'" [class.danger-chip]="o['finding_verdict'] !== 'supported'">
                        {{ o['finding_verdict'] }}
                      </span>
                    }
                  </div>
                </div>
                <button
                  type="button"
                  class="quote-snippet quote-jump-btn"
                  (click)="store.jumpToLocation(String(ms['id']), o['page'], o['line_no'], o['citing_text'])"
                  title="Jump to this citation passage in text"
                >
                  <span class="prose-xs">“{{ o['citing_text'] }}”</span>
                </button>
                <div class="row between tiny-meta">
                  <div class="row">
                    @for (fl of store.stringList(o['flags']); track fl) {
                      <span class="chip">{{ fl }}</span>
                    }
                  </div>
                  @if (o['matched_source_id']) {
                    <button type="button" class="link-btn tiny-link" (click)="store.cite.openSource(String(o['matched_slug'] || o['matched_source_id']))">
                      Inspect {{ o['matched_slug'] }} →
                    </button>
                  }
                </div>
                @if (o['finding_comment']) {
                  <div class="finding-note-box">{{ o['finding_comment'] }}</div>
                }
              </article>
            }
          </div>
        } @else {
          @if (store.citationAnomalies().length === 0) {
            <div class="empty">No reference-list mismatches detected.</div>
          } @else {
            <div class="stack-xs">
              @for (a of store.citationAnomalies(); track String(a['id'])) {
                <article class="cit-card">
                  <div class="row between">
                    <strong class="mono">{{ a['ref_key'] }}</strong>
                    <span class="chip warn-chip">
                      {{ a['entry_type'] === 'bib_only' ? 'In References, never cited' : 'Cited in text, missing in References' }}
                    </span>
                  </div>
                  @if (a['ref_text']) {
                    <div class="muted tiny-note">{{ a['ref_text'] }}</div>
                  }
                </article>
              }
            </div>
          }
        }
      }
    </div>
  `,
  styles: [`
    :host { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; }
    .panel-scroll { position: relative; flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 0.9rem 1rem 1.5rem; }
    .sub-card { padding: 0.8rem 0.9rem; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--bg); }
    .preset-row { gap: 0.35rem; }
    .sm-select { min-height: 28px; font-size: 0.8rem; padding: 0 0.45rem; }
    .cit-search { width: 140px; min-height: 28px; font-size: 0.8rem; }
    .cit-drop-bar { border-style: dashed; padding: 0.55rem 0.75rem; transition: border-color 120ms ease, background-color 120ms ease; }
    .cit-drop-bar.drag-over { border-color: var(--accent); background: var(--accent-soft); }
    .cit-card {
      padding: 0.65rem 0.75rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface);
      display: flex;
      flex-direction: column;
      gap: 0.35rem;
    }
    .cit-check-lbl { cursor: pointer; gap: 0.4rem; }
    .cit-check-disabled { cursor: not-allowed; opacity: 0.72; }
    .cit-check-disabled input:disabled { pointer-events: none; }
    .upload-ref-btn { position: relative; font-size: 0.76rem; color: var(--accent); }
    .disabled { opacity: 0.55; pointer-events: none; }
    .warn-chip { background: var(--warn-bg); color: var(--warn-fg); border-color: var(--warn-fg); }
    .ok-chip { background: var(--ok-bg); color: var(--ok-fg); border-color: var(--ok-fg); }
    .danger-chip { background: var(--danger-bg); color: var(--danger-fg); border-color: var(--danger); }
    .tiny-note { font-size: 0.8rem; }
    .tiny-meta { font-size: 0.74rem; }
    .tiny-link { font-size: 0.78rem; color: var(--accent); }
    .prose-xs { font-family: var(--font-read); font-size: 0.86rem; line-height: 1.48; }
    .finding-note-box { padding: 0.35rem 0.55rem; background: var(--surface-2); border-radius: var(--radius-sm); font-size: 0.82rem; }
    .quote-snippet {
      padding: 0.42rem 0.6rem;
      border: 0;
      border-left: 2px solid var(--border-strong);
      border-radius: 0 4px 4px 0;
      background: var(--surface-2);
      font-family: var(--font-read);
      font-size: 0.82rem;
      display: flex;
      flex-direction: column;
      gap: 0.18rem;
      text-align: left;
      white-space: normal;
      width: 100%;
    }
    .quote-jump-btn { cursor: pointer; color: var(--text); min-height: 0; font-weight: 400; transition: border-color 110ms ease, background-color 110ms ease; }
    .quote-jump-btn:hover, .quote-jump-btn:focus-visible { border-left-color: var(--accent); background: var(--hover); }
  `],
})
export class GradingCitationsTabComponent {
  readonly store = inject(GradingStore);
  readonly manuscript = input.required<Record<string, unknown>>();
  readonly String = String;
  readonly Number = Number;
}

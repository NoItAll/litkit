import { Component, inject, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { FocusTrapDirective } from '../../core/focus-trap';
import { AgentPromptsCardComponent } from '../../shared/agent-prompts-card.component';
import { AnnotationsOverviewComponent } from '../../shared/annotations-overview.component';
import { DocChatPaneComponent } from '../../shared/doc-chat-pane.component';
import { ExportMenuComponent } from '../../shared/export-menu.component';
import { ModelPickerComponent } from '../../shared/model-picker.component';
import { READER_SHELL_STYLES } from '../../shared/reader-shell.styles';
import { SourceViewerComponent } from '../../shared/source-viewer.component';
import { SplitHandleComponent } from '../../shared/split-handle.component';
import { GradingCitationsTabComponent } from './grading-citations-tab.component';
import { GradingFindingsTabComponent } from './grading-findings-tab.component';
import { GradingOverviewTabComponent } from './grading-overview-tab.component';
import { GradingRubricGradeTabComponent } from './grading-rubric-grade-tab.component';
import { GradingStore } from './grading.store';

@Component({
  selector: 'lk-grading-workbench',
  standalone: true,
  imports: [
    FormsModule,
    FocusTrapDirective,
    AgentPromptsCardComponent,
    ExportMenuComponent,
    ModelPickerComponent,
    DocChatPaneComponent,
    SplitHandleComponent,
    SourceViewerComponent,
    AnnotationsOverviewComponent,
    GradingOverviewTabComponent,
    GradingCitationsTabComponent,
    GradingFindingsTabComponent,
    GradingRubricGradeTabComponent,
  ],
  template: `
    <div class="reader-shell">
      @if (store.dossierData(); as dd) {
        @let ev = store.asRecord(dd['evaluation']);
        @let ms = store.asRecord(dd['manuscript']);
        <header class="reader-toolbar grading-toolbar">
          <div class="tb-left">
            <button type="button" class="ghost sm tb-back" (click)="store.backToDossiers()">← Dossiers</button>
            <span class="tb-title" [title]="String(ev['title'] || '')">{{ ev['title'] }}</span>
            <span class="chip tb-chip">{{ store.docTypeLabel(ev['doc_type']) }}</span>
            @if (ev['draft_label']) { <span class="chip mono tb-chip">{{ ev['draft_label'] }}</span> }
            @if (ev['overall_grade']) { <span class="chip ok-chip tb-chip">Grade: {{ ev['overall_grade'] }}</span> }
            @if (ms['has_body']) {
              <span class="tb-meta muted">{{ Number(ms['pages'] || 0) > 0 ? ms['pages'] + ' pp.' : ms['lines'] + ' l.' }}</span>
            }
            @if (store.followsInfo(); as fl) {
              <button
                type="button"
                class="link-btn sub-link tb-follows"
                (click)="store.openDossier(String(fl['slug']))"
                [title]="'Follows ' + fl['slug']"
              >
                ↳ {{ fl['slug'] }}
              </button>
            }
            <span class="tb-sep" aria-hidden="true"></span>
            <div class="doc-strip row" [class.has-attachments]="store.attachments().length > 0">
              @if (!ms['has_body']) {
                <span class="chip warn-chip tb-chip">No manuscript yet</span>
              }
              @if (ms['has_body'] || store.attachments().length > 0) {
                <div class="doc-tabs row" role="tablist" aria-label="Dossier documents">
                  @if (ms['has_body']) {
                    <button
                      type="button"
                      role="tab"
                      class="pill doc-pill"
                      [class.active]="store.activeDoc()?.['id'] === ms['id']"
                      [attr.aria-selected]="store.activeDoc()?.['id'] === ms['id']"
                      (click)="store.selectActiveDoc(String(ms['id']))"
                    >
                      Main Document
                    </button>
                  }
                  @for (att of store.attachments(); track String(att['id'])) {
                    <button
                      type="button"
                      role="tab"
                      class="pill doc-pill"
                      [class.active]="store.activeDoc()?.['id'] === att['id']"
                      [attr.aria-selected]="store.activeDoc()?.['id'] === att['id']"
                      (click)="store.selectActiveDoc(String(att['id']))"
                      [title]="(att['resource_kind'] || 'file') + ': ' + att['title']"
                    >
                      <span class="muted">{{ att['resource_kind'] || 'file' }}:</span> {{ att['title'] }}
                    </button>
                  }
                </div>
              }
            </div>
          </div>

          <div class="tb-right">
            @if (store.nextUngradedDossier(); as nextD) {
              <button
                type="button"
                class="ghost sm"
                [attr.aria-label]="'Next ungraded dossier: ' + String(nextD['title'] || nextD['slug'])"
                [title]="'Jump to next ungraded dossier: ' + String(nextD['title'] || nextD['slug'])"
                (click)="store.openDossier(String(nextD['slug']))"
              >
                Next ungraded →
              </button>
            }
            <label
              class="btn sm"
              [class.disabled]="store.uploadingBody()"
              [title]="ms['has_body'] ? 'Replace the main manuscript file (.pdf, .md, .txt) of this dossier in place' : 'Upload the main manuscript file (.pdf, .md, .txt) for this dossier'"
            >
              {{ store.uploadingBody() ? 'Uploading…' : (ms['has_body'] ? 'Replace Doc' : '+ Manuscript') }}
              <input
                type="file"
                accept=".pdf,.md,.txt"
                class="sr-only"
                [attr.aria-label]="ms['has_body'] ? 'Replace main manuscript file' : 'Upload main manuscript file'"
                [disabled]="store.uploadingBody()"
                (change)="store.onUploadBody($event)"
              />
            </label>
            <button
              type="button"
              class="sm"
              [class.active-btn]="store.attachBarOpen()"
              [attr.aria-expanded]="store.attachBarOpen()"
              (click)="store.attachBarOpen.set(!store.attachBarOpen())"
            >
              + Attach Material
            </button>
            <lk-export-menu kind="evaluation" [entityId]="String(ev['id'])" [compact]="true" />
            <button
              type="button"
              class="sm"
              [class.active-btn]="store.panelOpen()"
              [attr.aria-pressed]="store.panelOpen()"
              (click)="store.panelOpen.set(!store.panelOpen())"
            >
              Panel
            </button>
          </div>
        </header>

        @if (store.confirmReplaceBody() && store.pendingReplaceFile(); as repFile) {
          <section class="attach-drawer warn-drawer row between">
            <span>
              <strong>Replace existing manuscript file?</strong>
              The current file will be replaced with <span class="mono">{{ repFile.name }}</span>.
              @if (store.findings().length > 0) {
                {{ store.findings().length }} existing {{ store.findings().length === 1 ? 'review note refers' : 'review notes refer' }} to its pages.
              }
            </span>
            <div class="row nowrap">
              <button type="button" class="danger sm" [disabled]="store.uploadingBody()" (click)="store.confirmUploadReplacementBody()">
                {{ store.uploadingBody() ? 'Replacing…' : 'Confirm Replace' }}
              </button>
              <button type="button" class="ghost sm" [disabled]="store.uploadingBody()" (click)="store.cancelReplaceBody()">Cancel</button>
            </div>
          </section>
        }

        @if (store.attachBarOpen()) {
          <section class="attach-drawer row between">
            <div class="row grow">
              <select [(ngModel)]="store.attachKind" name="attKind" class="sm-select" aria-label="Attachment kind">
                <option value="transcript">Interview / Transcript</option>
                <option value="table">Table / CSV Data</option>
                <option value="appendix">Appendix / Guide</option>
                <option value="code">Codebook / Code</option>
                <option value="data">Dataset</option>
                <option value="other">Other</option>
              </select>
              <input
                type="text"
                [(ngModel)]="store.attachTitle"
                name="attTitle"
                class="grow"
                placeholder="Optional title (defaults to filename)…"
                aria-label="Attachment title"
              />
              <label class="btn primary sm" [class.disabled]="store.uploadingAtt()">
                {{ store.uploadingAtt() ? 'Attaching…' : 'Choose file (.pdf, .txt, .md, .csv)' }}
                <input type="file" multiple accept=".pdf,.txt,.md,.csv" class="sr-only" [disabled]="store.uploadingAtt()" (change)="store.onUploadAttachments($event)" />
              </label>
            </div>
            <button type="button" class="ghost sm" (click)="store.attachBarOpen.set(false)">Close</button>
          </section>
        }

        <div
          class="reader-body"
          [class.split-dragging]="store.splitDragging()"
          [style.--reader-left-pct]="store.leftPanePct() + '%'"
        >
          <div class="reader-left" [class.full-width]="!store.panelOpen()">
            @if (store.activeDoc(); as doc) {
              @for (vKey of [store.viewerMountKey(doc)]; track vKey) {
                <lk-source-viewer
                  [source]="doc"
                  mode="grading"
                  [jumpTarget]="store.viewerJump()"
                  [refreshTick]="store.viewerRefreshTick()"
                  [showAddPageToChat]="true"
                  (annotationsChange)="store.annotations.set($event)"
                  (pageChange)="store.onViewerPageChange($event)"
                  (discussSelection)="store.onDiscussSelection($event)"
                  (addComment)="store.onSelectionAddComment($event)"
                  (checkCitation)="store.onSelectionCheckCitation($event)"
                  (annotationAction)="store.onAnnotationAddComment($event)"
                  (addPageToChat)="store.onViewerAddPageToChat($event)"
                />
              }
            } @else {
              <div class="empty-doc">
                <div class="empty">
                  This dossier has no files yet. Click <strong>+ Manuscript</strong> for an exposée/manuscript, or <strong>+ Attach Material</strong> to upload interviews, CSVs, or appendices first.
                </div>
              </div>
            }
          </div>

          @if (store.panelOpen()) {
            <lk-split-handle
              [pct]="store.leftPanePct()"
              [storageKey]="store.splitStorageKey"
              [defaultPct]="store.splitDefaultPct"
              ariaLabel="Resize document and grading panel"
              (pctChange)="store.leftPanePct.set($event)"
              (draggingChange)="store.splitDragging.set($event)"
            />
            <aside class="reader-right" aria-label="Grading companion panel">
              <div class="panel-head">
                <nav class="panel-tabs" role="tablist" aria-label="Grading companion views">
                  <button type="button" role="tab" [class.active]="store.tab() === 'chat'" [attr.aria-selected]="store.tab() === 'chat'" (click)="store.openChatTab()">Chat</button>
                  <button
                    type="button"
                    role="tab"
                    [class.active]="store.tab() === 'highlights'"
                    [attr.aria-selected]="store.tab() === 'highlights'"
                    [title]="store.commentedAnnotationsCount() > 0 ? store.annotations().length + ' annotations · ' + store.commentedAnnotationsCount() + ' with comments' : 'Annotations & comments'"
                    (click)="store.setActiveTab('highlights')"
                  >
                    Annotations @if (store.annotations().length > 0) { ({{ store.annotations().length }}) }
                  </button>
                  <button type="button" role="tab" [class.active]="store.tab() === 'findings'" [attr.aria-selected]="store.tab() === 'findings'" (click)="store.setActiveTab('findings')">
                    Review notes @if (store.findings().length > 0) { ({{ store.findings().length }}) }
                  </button>
                  <button type="button" role="tab" [class.active]="store.tab() === 'overview'" [attr.aria-selected]="store.tab() === 'overview'" (click)="store.setActiveTab('overview')">
                    Overview @if (store.runningDossierJobsCount() > 0) { <span class="tab-running-badge" [title]="store.runningDossierJobsCount() + ' check(s) running'">({{ store.runningDossierJobsCount() }})</span> }
                  </button>
                  <button type="button" role="tab" [class.active]="store.tab() === 'citations'" [attr.aria-selected]="store.tab() === 'citations'" (click)="store.openCitationsTab()">
                    Citations @if (store.citationTotal() > 0) { ({{ store.citationTotal() }}) }
                  </button>
                  <button type="button" role="tab" [class.active]="store.tab() === 'grade'" [attr.aria-selected]="store.tab() === 'grade'" (click)="store.setActiveTab('grade')">Grade</button>
                </nav>

                <div class="pop-anchor panel-check-anchor">
                  <button
                    type="button"
                    class="sm panel-check-btn"
                    [class.active-btn]="store.checkMenuOpen()"
                    [attr.aria-expanded]="store.checkMenuOpen()"
                    aria-haspopup="dialog"
                    (click)="store.toggleCheckMenu($event)"
                    title="Run targeted /verify checks on this dossier"
                  >
                    Check…
                  </button>
                  @if (store.checkMenuOpen()) {
                    <div class="popover-box check-pop" role="dialog" aria-label="Run dossier checks" (click)="$event.stopPropagation()">
                      <p class="muted tiny-note check-pop-hint">Agents record review notes as leads; confirming (✓) promotes them to your report.</p>
                      <div class="check-checks">
                        @for (t of store.checkTargets(ms); track t.key) {
                          <label class="check-inline" [title]="t.hint">
                            <input
                              type="checkbox"
                              [checked]="store.checkSelected().has(t.key)"
                              (change)="store.toggleCheckTarget(t.key, $any($event.target).checked)"
                            />
                            <span>{{ t.label }}</span>
                          </label>
                        }
                      </div>

                      <div class="check-mode-row">
                        <label class="check-inline" title="Search and read targeted sections via grep">
                          <input
                            type="radio"
                            name="checkMode"
                            value="search"
                            [checked]="store.checkMode() === 'search'"
                            (change)="store.checkMode.set('search')"
                          />
                          <span>search</span>
                        </label>
                        <label class="check-inline" title="Read the full manuscript text and tables without skipping sections">
                          <input
                            type="radio"
                            name="checkMode"
                            value="full"
                            [checked]="store.checkMode() === 'full'"
                            (change)="store.checkMode.set('full')"
                          />
                          <span>full</span>
                        </label>
                      </div>

                      <div class="check-model-row">
                        <span class="muted tiny-meta">Model (optional — defaults to Secondary LLM unless overridden)</span>
                        <lk-model-picker
                          [model]="store.checkModel()"
                          [placeholder]="store.checkModelPlaceholder()"
                          ariaLabel="Verification model"
                          [disabled]="!store.ws.online()"
                          (modelChange)="store.checkModel.set($event)"
                        />
                      </div>

                      @if (!store.ws.online()) {
                        <div class="muted tiny-meta">Agent offline — check actions require a connected model backend.</div>
                      }

                      <div class="row between">
                        <button type="button" class="ghost sm" (click)="store.closeCheckMenu()">Cancel</button>
                        <button
                          type="button"
                          class="primary sm"
                          [disabled]="!store.ws.online() || store.checkStarting() || store.selectedCheckKeys(ms).length === 0"
                          (click)="store.runSelectedChecks(ms)"
                        >
                          Run
                        </button>
                      </div>
                    </div>
                  }
                </div>
              </div>

              <div class="panel-body">
                @if (store.gradingPermissions().length > 0 || store.gradingQuestions().length > 0) {
                  <div class="grading-prompts-wrap">
                    <lk-agent-prompts-card
                      [permissions]="store.gradingPermissions()"
                      [questions]="store.gradingQuestions()"
                      [compact]="true"
                    />
                  </div>
                }

                @if (store.tab() === 'overview') {
                  <lk-grading-overview-tab [manuscript]="ms" />
                }

                @if (store.tab() === 'citations') {
                  <lk-grading-citations-tab [manuscript]="ms" />
                }

                @if (store.tab() === 'findings') {
                  <lk-grading-findings-tab />
                }

                @if (store.tab() === 'highlights') {
                  <div class="panel-scroll">
                    <lk-annotations-overview
                      [annotations]="store.annotations()"
                      [source]="store.activeDoc()"
                      [docLabel]="store.attachments().length > 0 && store.activeDoc() ? (store.activeDoc()?.['id'] === ms['id'] ? 'Main Document' : String(store.activeDoc()?.['title'] || '')) : ''"
                      mode="grading"
                      (jump)="store.jumpToAnnotation($event)"
                      (promote)="store.onAnnotationAddComment($event)"
                      (changed)="store.viewerRefreshTick.update(n => n + 1)"
                    />
                  </div>
                }

                @if (store.tab() === 'grade') {
                  <lk-grading-rubric-grade-tab [evaluation]="ev" />
                }

                @if (store.tab() === 'chat') {
                  <lk-doc-chat-pane
                    [ctrl]="store.docChat"
                    [contextChips]="store.chatContextChips()"
                    [currentPage]="store.activeDoc() && Number(store.activeDoc()!['pages'] || 0) > 0 ? store.viewerPage() : null"
                    [totalPages]="store.activeDoc() ? Number(store.activeDoc()!['pages'] || 0) : 0"
                    [pageLabels]="store.activeDocPageLabels()"
                    [annotations]="store.annotations()"
                    emptyHint="Ask about this dossier and its attached materials, or type / for modes, /viz (visualizer subagent), or /compact."
                    (saveFinding)="openReviewNoteFromChat($event)"
                  />
                }
              </div>
            </aside>
          }
        </div>

        @if (store.editingFinding(); as ef) {
          <div class="modal-backdrop note-modal-backdrop" (click)="store.cancelEditFindingNote()">
            <section
              class="modal-card note-modal-card"
              role="dialog"
              aria-modal="true"
              aria-label="Edit review note"
              lkFocusTrap
              [trapEscape]="true"
              (escapeClose)="store.cancelEditFindingNote()"
              (click)="$event.stopPropagation()"
            >
              <header class="row between note-modal-head">
                <div class="row">
                  <strong>Edit Review Note</strong>
                  <span class="chip">{{ store.categoryLabel(ef['category']) }}</span>
                  <span class="chip mono">{{ ef['verdict_kind'] }}</span>
                  @if (store.findingPage(ef) || store.findingLine(ef)) {
                    <span class="chip mono">{{ store.formatFindingLocator(ef) }}</span>
                  }
                </div>
                <button type="button" class="ghost sm" (click)="store.cancelEditFindingNote()" aria-label="Close">✕</button>
              </header>

              @if (ef['ai_comment'] || store.findingQuotes(ef).length > 0) {
                <div class="note-modal-context">
                  @if (ef['ai_comment']) {
                    <div class="prose-xs">{{ ef['ai_comment'] }}</div>
                  }
                  @for (ex of store.findingQuotes(ef); track $index) {
                    <div class="quote-snippet">
                      <span class="tiny-meta muted">{{ ex.label }}:</span> “{{ ex.text }}”
                    </div>
                  }
                </div>
              }

              <form class="stack" (ngSubmit)="store.saveFindingNote(String(ef['id']), String(ef['check_state'] || 'unchecked'))">
                <textarea
                  class="note-modal-ta"
                  [(ngModel)]="store.editingFindingNote"
                  (ngModelChange)="store.confirmDiscardFindingNote.set(false)"
                  name="efNoteModal"
                  rows="8"
                  placeholder="Write your review note… (Cmd/Ctrl+Enter to save)"
                  aria-label="Review note"
                  data-autofocus
                  (keydown)="store.onFindingNoteKeydown($event, ef)"
                ></textarea>

                @if (store.confirmDiscardFindingNote()) {
                  <div class="alert warn row between">
                    <span>You have unsaved changes to this note.</span>
                    <div class="row">
                      <button type="button" class="ghost sm" (click)="store.confirmDiscardFindingNote.set(false)">Keep editing</button>
                      <button type="button" class="danger sm" (click)="store.discardFindingNoteEdits()">Discard changes</button>
                    </div>
                  </div>
                }

                <footer class="row between note-modal-foot">
                  <span class="muted tiny-meta">
                    @if (ef['check_state'] === 'unchecked' || ef['check_state'] === 'expired') {
                      Save keeps current status, or use Save &amp; Confirm ✓ to include in the student report.
                    } @else {
                      Cmd/Ctrl+Enter to save · Esc to cancel
                    }
                  </span>
                  <div class="row">
                    <button type="button" class="ghost sm" [disabled]="store.savingFindingNote()" (click)="store.cancelEditFindingNote()">Cancel</button>
                    <button type="submit" [class]="(ef['owner'] !== 'human' || ef['check_state'] !== 'checked') ? 'sm' : 'primary sm'" [disabled]="store.savingFindingNote()">
                      {{ store.savingFindingNote() ? 'Saving…' : 'Save note' }}
                    </button>
                    @if (ef['owner'] !== 'human' || ef['check_state'] !== 'checked') {
                      <button
                        type="button"
                        class="primary sm"
                        [disabled]="store.savingFindingNote()"
                        (click)="store.saveAndConfirmFindingNote(String(ef['id']))"
                      >
                        Save &amp; Confirm ✓
                      </button>
                    }
                  </div>
                </footer>
              </form>
            </section>
          </div>
        }
      } @else {
        <div class="page-wrap">
          <div class="empty">
            @if (store.loading()) {
              Loading dossier…
            } @else {
              Dossier not found. <button type="button" class="link-btn" (click)="store.backToDossiers()">Return to Dossiers</button>
            }
          </div>
        </div>
      }
    </div>
  `,
  styles: [
    READER_SHELL_STYLES,
    `
      :host { display: block; height: 100%; }
      .grading-toolbar { flex-wrap: wrap; gap: 0.28rem 0.5rem; padding: 0.26rem 0.65rem; min-height: 36px; }
      .tb-left { flex: 1 1 380px; gap: 0.36rem; overflow: hidden; }
      .tb-right { gap: 0.35rem; margin-left: auto; }
      .tb-back { padding: 0.14rem 0.4rem; flex: 0 0 auto; }
      .tb-title { font-weight: 620; font-size: 0.88rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 72px; max-width: 210px; flex: 0 1 auto; }
      .tb-chip { padding: 0.08rem 0.42rem; font-size: 0.72rem; flex: 0 0 auto; }
      .tb-meta { font-size: 0.75rem; white-space: nowrap; flex: 0 0 auto; }
      .tb-follows { white-space: nowrap; flex: 0 1 auto; max-width: 110px; overflow: hidden; text-overflow: ellipsis; }
      .tb-sep { width: 1px; height: 18px; background: var(--border); flex: 0 0 auto; margin: 0 0.1rem; }
      .sub-link { font-size: 0.75rem; color: var(--accent); }
      .warn-chip { background: var(--warn-bg); color: var(--warn-fg); border-color: var(--warn-fg); }
      .ok-chip { background: var(--ok-bg); color: var(--ok-fg); border-color: var(--ok-fg); }
      .disabled { opacity: 0.55; pointer-events: none; }

      .attach-drawer { flex: 0 0 auto; padding: 0.55rem 0.9rem; background: var(--surface-2); border-bottom: 1px solid var(--border); gap: 0.5rem; }
      .warn-drawer { background: var(--warn-bg); color: var(--warn-fg); border-bottom-color: var(--warn-fg); }
      .sm-select { min-height: 28px; font-size: 0.8rem; padding: 0 0.45rem; }

      .doc-strip { flex: 1 1 auto; min-width: 108px; gap: 0.3rem; overflow-x: auto; flex-wrap: nowrap; scrollbar-width: none; }
      .doc-strip::-webkit-scrollbar { display: none; }
      .doc-tabs { gap: 0.3rem; flex-wrap: nowrap; }
      .doc-pill {
        display: inline-block;
        min-height: 24px;
        max-width: 220px;
        padding: 0.1rem 0.55rem;
        font-size: 0.75rem;
        line-height: 20px;
        flex: 0 0 auto;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .empty-doc { padding: 2rem; margin: auto; max-width: 480px; }

      .panel-tabs button:focus-visible { outline-offset: -2px; }
      .panel-check-anchor { position: relative; flex: 0 0 auto; }
      .panel-check-btn { white-space: nowrap; font-size: 0.78rem; }
      .check-pop {
        position: absolute;
        right: 0;
        top: calc(100% + 4px);
        z-index: 46;
        width: min(300px, calc(100vw - 24px));
        max-height: calc(100vh - 140px);
        overflow-y: auto;
        background: var(--surface);
        border: 1px solid var(--border);
        border-radius: var(--radius);
        box-shadow: var(--shadow-md);
        padding: 0.65rem 0.75rem;
        display: flex;
        flex-direction: column;
        gap: 0.45rem;
      }
      .check-pop-hint { margin: 0; }
      .check-checks { display: flex; flex-direction: column; gap: 0.35rem; max-height: 240px; overflow-y: auto; padding-right: 0.2rem; }
      .check-mode-row { display: flex; gap: 0.85rem; padding-top: 0.35rem; border-top: 1px solid var(--border); }
      .check-model-row { display: flex; flex-direction: column; gap: 0.25rem; padding-top: 0.35rem; border-top: 1px solid var(--border); }
      .check-model-row lk-model-picker { width: 100%; --model-picker-max-width: 100%; }
      .panel-body { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
      .panel-scroll { position: relative; flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 0.9rem 1rem 1.5rem; }
      .grading-prompts-wrap { padding: 0.6rem 0.75rem 0; flex-shrink: 0; }
      .tab-running-badge { color: var(--accent); font-weight: 600; }
      .tiny-note { font-size: 0.8rem; }
      .tiny-meta { font-size: 0.74rem; }
      .prose-xs { font-family: var(--font-read); font-size: 0.86rem; line-height: 1.48; }
      .quote-snippet {
        padding: 0.42rem 0.6rem;
        border-left: 2px solid var(--border-strong);
        border-radius: 0 4px 4px 0;
        background: var(--surface-2);
        font-family: var(--font-read);
        font-size: 0.82rem;
      }

      .note-modal-backdrop { backdrop-filter: blur(2px); }
      .note-modal-card { width: min(640px, 94vw); max-height: 86vh; overflow-y: auto; gap: 0.75rem; padding: 1rem 1.15rem; border-color: var(--border-strong); }
      .note-modal-head { padding-bottom: 0.55rem; border-bottom: 1px solid var(--border); }
      .note-modal-context { display: flex; flex-direction: column; gap: 0.45rem; max-height: 150px; overflow-y: auto; padding: 0.55rem 0.65rem; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--bg); }
      .note-modal-ta { width: 100%; min-height: 170px; resize: vertical; font-family: var(--font-read); font-size: 0.92rem; line-height: 1.55; padding: 0.65rem 0.75rem; }
      .note-modal-foot { flex-wrap: wrap; gap: 0.5rem; padding-top: 0.25rem; }

      @media (max-width: 1380px) {
        .panel-tabs button { padding: 0.26rem 0.36rem; font-size: 0.75rem; }
        .panel-check-btn { padding: 0.12rem 0.42rem; font-size: 0.74rem; }
      }
      @media (max-width: 960px) {
        .reader-body { flex-direction: column; }
        .reader-left, .reader-right { flex: 1 1 50%; }
        .split-handle { display: none; }
        .reader-right { border-left: 0; border-top: 1px solid var(--border); }
      }
    `,
  ],
})
export class GradingWorkbenchComponent {
  readonly store = inject(GradingStore);
  readonly String = String;
  readonly Number = Number;
  readonly sourceViewer = viewChild(SourceViewerComponent);

  openReviewNoteFromChat(text: string): void {
    this.store.openReviewNoteFromChat(text);
  }
}

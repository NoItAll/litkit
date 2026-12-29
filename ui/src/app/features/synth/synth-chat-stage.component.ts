import { Component, inject, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { FocusTrapDirective } from '../../core/focus-trap';
import { ChatPanelComponent } from '../../shared/chat-panel.component';
import { SynthStore } from './synth.store';

@Component({
  selector: 'lk-synth-chat-stage',
  standalone: true,
  imports: [FormsModule, ChatPanelComponent, FocusTrapDirective],
  template: `
    <div class="chat-stage-wrap" [class.split-stage]="store.stageView() === 'split'">
      @if (store.activeChat()) {
        <div class="context-bar">
          <div class="scope-group">
            @if (!store.hasPaperScope()) {
              <span class="muted-badge">All sources</span>
            } @else {
              @for (col of store.activeScope().collections; track col) {
                <span class="ctx-chip">
                  <span class="ctx-kind">Col</span>
                  <span>{{ col }}</span>
                  <button type="button" class="chip-x" (click)="store.removeScopeCollection(col)" aria-label="Remove collection">×</button>
                </span>
              }
              @for (srcRef of store.activeScope().sources; track srcRef) {
                <span class="ctx-chip">
                  <span>{{ store.sourceLabel(srcRef) }}</span>
                  <button type="button" class="chip-x" (click)="store.removeScopeSource(srcRef)" aria-label="Remove source">×</button>
                </span>
              }
              @for (clRef of store.activeScope().clusters; track clRef) {
                <span class="ctx-chip">
                  <span class="ctx-kind">Cluster</span>
                  <span>{{ clRef }}</span>
                  <button type="button" class="chip-x" (click)="store.removeScopeCluster(clRef)" aria-label="Remove cluster">×</button>
                </span>
              }
              @for (cbRef of store.activeScope().codebooks; track cbRef) {
                <span class="ctx-chip">
                  <span class="ctx-kind">Codebook</span>
                  <span>{{ cbRef }}</span>
                  <button type="button" class="chip-x" (click)="store.removeScopeCodebook(cbRef)" aria-label="Remove codebook">×</button>
                </span>
              }
              @for (stRef of store.activeScope().studies; track stRef) {
                <span class="ctx-chip">
                  <span class="ctx-kind">Study</span>
                  <span>{{ stRef }}</span>
                  <button type="button" class="chip-x" (click)="store.removeScopeStudy(stRef)" aria-label="Remove study">×</button>
                </span>
              }
              @if (store.activeScope().review) {
                <span class="ctx-chip">
                  <span class="ctx-kind">Review</span>
                  <span>{{ store.activeScope().review }}</span>
                  <button type="button" class="chip-x" (click)="store.clearScopeReview()" aria-label="Remove review">×</button>
                </span>
              }
            }

            <div class="popover-wrap scope-popover-wrap">
              <button type="button" class="pill" [class.active]="store.scopePopoverOpen()" (click)="store.toggleScopePopover($event)">
                + Scope
              </button>

              @if (store.scopePopoverOpen()) {
                <div
                  class="popover-panel"
                  lkFocusTrap
                  [trapEscape]="true"
                  (escapeClose)="store.scopePopoverOpen.set(false)"
                  (click)="$event.stopPropagation()"
                >
                  <div class="popover-head">
                    <input
                      type="search"
                      [ngModel]="store.scopeSearch()"
                      (ngModelChange)="store.scopeSearch.set($event)"
                      name="scopeSearch"
                      placeholder="Filter collections, sources, clusters, reviews…"
                      class="popover-search"
                      data-autofocus
                    />
                    @if (store.hasPaperScope()) {
                      <button type="button" class="ghost sm" (click)="store.clearAllPaperScope()">All sources</button>
                    }
                  </div>

                  <div class="popover-body">
                    @if (store.filteredCollections().length > 0) {
                      <div class="pop-section">
                        <div class="pop-label">Collections</div>
                        @for (c of store.filteredCollections(); track c['id']) {
                          <button
                            type="button"
                            class="pop-option"
                            [class.selected]="store.activeScope().collections.includes(String(c['name']))"
                            (click)="store.toggleScopeCollection(String(c['name']))"
                          >
                            <span class="pop-check">{{ store.activeScope().collections.includes(String(c['name'])) ? '✓' : '' }}</span>
                            <span class="pop-text">{{ c['path'] || c['name'] }}</span>
                          </button>
                        }
                      </div>
                    }

                    @if (store.filteredPapers().length > 0) {
                      <div class="pop-section">
                        <div class="pop-label">Sources</div>
                        @for (p of store.filteredPapers(); track p['id']) {
                          <button
                            type="button"
                            class="pop-option"
                            [class.selected]="store.isPaperInScope(p)"
                            (click)="store.toggleScopeSource(p)"
                          >
                            <span class="pop-check">{{ store.isPaperInScope(p) ? '✓' : '' }}</span>
                            <span class="pop-text">{{ p['title'] || p['slug'] }}</span>
                          </button>
                        }
                      </div>
                    }

                    @if (store.filteredCodebooks().length > 0) {
                      <div class="pop-section">
                        <div class="pop-label">Codebooks</div>
                        @for (cb of store.filteredCodebooks(); track cb['id']) {
                          <button
                            type="button"
                            class="pop-option"
                            [class.selected]="store.activeScope().codebooks.includes(String(cb['slug']))"
                            (click)="store.toggleScopeCodebook(String(cb['slug']))"
                          >
                            <span class="pop-check">{{ store.activeScope().codebooks.includes(String(cb['slug'])) ? '✓' : '' }}</span>
                            <span class="pop-text">{{ cb['title'] || cb['slug'] }}</span>
                          </button>
                        }
                      </div>
                    }

                    @if (store.filteredStudies().length > 0) {
                      <div class="pop-section">
                        <div class="pop-label">Studies</div>
                        @for (st of store.filteredStudies(); track st['id']) {
                          <button
                            type="button"
                            class="pop-option"
                            [class.selected]="store.activeScope().studies.includes(String(st['name']))"
                            (click)="store.toggleScopeStudy(String(st['name']))"
                          >
                            <span class="pop-check">{{ store.activeScope().studies.includes(String(st['name'])) ? '✓' : '' }}</span>
                            <span class="pop-text">{{ st['name'] }}</span>
                          </button>
                        }
                      </div>
                    }

                    @if (store.filteredClusters().length > 0) {
                      <div class="pop-section">
                        <div class="pop-label">Clusters</div>
                        @for (cl of store.filteredClusters(); track cl['id']) {
                          <button
                            type="button"
                            class="pop-option"
                            [class.selected]="store.activeScope().clusters.includes(String(cl['slug']))"
                            (click)="store.toggleScopeCluster(String(cl['slug']))"
                          >
                            <span class="pop-check">{{ store.activeScope().clusters.includes(String(cl['slug'])) ? '✓' : '' }}</span>
                            <span class="pop-text">{{ cl['title'] || cl['slug'] }}</span>
                          </button>
                        }
                      </div>
                    }

                    @if (store.filteredReviews().length > 0) {
                      <div class="pop-section">
                        <div class="pop-label">Reviews</div>
                        @for (rv of store.filteredReviews(); track rv['id']) {
                          <button
                            type="button"
                            class="pop-option"
                            [class.selected]="store.activeScope().review === String(rv['slug'])"
                            (click)="store.toggleScopeReview(String(rv['slug']))"
                          >
                            <span class="pop-check">{{ store.activeScope().review === String(rv['slug']) ? '✓' : '' }}</span>
                            <span class="pop-text">{{ rv['title'] || rv['slug'] }}</span>
                          </button>
                        }
                      </div>
                    }

                    @if (
                      store.filteredCollections().length === 0 &&
                      store.filteredPapers().length === 0 &&
                      store.filteredCodebooks().length === 0 &&
                      store.filteredStudies().length === 0 &&
                      store.filteredClusters().length === 0 &&
                      store.filteredReviews().length === 0
                    ) {
                      <div class="pop-empty muted">No matching items.</div>
                    }
                  </div>
                </div>
              }
            </div>
          </div>

          <span class="bar-sep" aria-hidden="true"></span>

          <div class="notes-group">
            @if (store.primaryNote(); as pn) {
              <span class="ctx-chip note-chip">
                <span class="ctx-kind">Note</span>
                <button type="button" class="chip-open-btn" (click)="store.openNoteInSplit(String(pn['slug']))" title="Open note beside chat">
                  {{ pn['title'] || pn['slug'] }}
                </button>
                <button type="button" class="chip-x" (click)="store.detachPrimaryNote()" aria-label="Detach note">×</button>
              </span>
            }

            @for (en of store.extraAttachedNotes(); track en['id']) {
              <span class="ctx-chip note-chip">
                <span class="ctx-kind">Note</span>
                <button type="button" class="chip-open-btn" (click)="store.openNoteInSplit(String(en['slug']))" title="Open note beside chat">
                  {{ en['title'] || en['slug'] }}
                </button>
                <button type="button" class="chip-x" (click)="store.detachExtraNote(String(en['id']), String(en['slug']))" aria-label="Detach note">×</button>
              </span>
            }

            <div class="popover-wrap note-popover-wrap">
              <button type="button" class="pill" [class.active]="store.notePopoverOpen()" (click)="store.toggleNotePopover($event)">
                + Attach Note
              </button>

              @if (store.notePopoverOpen()) {
                <div
                  class="popover-panel"
                  lkFocusTrap
                  [trapEscape]="true"
                  (escapeClose)="store.notePopoverOpen.set(false)"
                  (click)="$event.stopPropagation()"
                >
                  <div class="popover-head">
                    <input
                      type="search"
                      [ngModel]="store.attachNoteSearch()"
                      (ngModelChange)="store.attachNoteSearch.set($event)"
                      name="attachNoteSearch"
                      placeholder="Search personal notes…"
                      class="popover-search"
                      data-autofocus
                    />
                  </div>

                  <div class="popover-body">
                    @if (store.filteredAttachNotes().length === 0) {
                      <div class="pop-empty muted">No personal notes found.</div>
                    } @else {
                      @for (n of store.filteredAttachNotes(); track n['id']) {
                        <button
                          type="button"
                          class="pop-option"
                          [class.selected]="store.isNoteAttached(n)"
                          (click)="store.toggleAttachedNote(n)"
                        >
                          <span class="pop-check">{{ store.isNoteAttached(n) ? '✓' : '' }}</span>
                          <span class="pop-text">{{ n['title'] || n['slug'] }}</span>
                        </button>
                      }
                    }
                  </div>
                </div>
              }
            </div>
          </div>
        </div>
      }

      @if (store.createNoteOpen()) {
        <section
          class="save-synth-card"
          aria-label="Save reply as new note"
          lkFocusTrap
          [trapEscape]="true"
          (escapeClose)="store.createNoteOpen.set(false)"
        >
          <div class="row between save-synth-head">
            <strong>Create Synthesis Note{{ store.activeProject() ? ' in “' + store.activeProject()!['title'] + '”' : '' }}</strong>
            <button type="button" class="ghost sm" (click)="store.createNoteOpen.set(false)">Cancel</button>
          </div>
          <form class="save-synth-form" (ngSubmit)="store.submitCreateNoteFromReply()">
            <input
              type="text"
              [(ngModel)]="store.newNoteFromReplyTitle"
              name="newNoteReplyTitle"
              placeholder="Note title…"
              required
              data-autofocus
            />
            <textarea
              [(ngModel)]="store.newNoteFromReplyBody"
              name="newNoteReplyBody"
              rows="4"
              placeholder="Markdown note content…"
              required
            ></textarea>
            <div class="row between">
              <span class="muted">Opens beside the chat with Live Preview, versions &amp; [[wikilinks]].</span>
              <button type="submit" class="primary sm" [disabled]="!store.newNoteFromReplyTitle.trim() || store.savingNewNote()">
                {{ store.savingNewNote() ? 'Saving…' : 'Create Note' }}
              </button>
            </div>
          </form>
        </section>
      }

      <div class="chat-host">
        @if (store.activeChat()) {
          <lk-chat-panel
            mode="synth"
            [chat]="store.activeChat()"
            [selectedModel]="store.selectedModel()"
            [thinking]="store.selectedThinking()"
            [syncRev]="store.chatSyncRev()"
            [stance]="store.stance()"
            [propose]="store.allowPropose()"
            [sending]="store.isSendingActiveChat()"
            [linkedRefs]="store.activeScope().linked_refs"
            [emptyHint]="store.emptyChatHint()"
            [showInsertVizInNote]="true"
            (send)="store.onSendTurn($event)"
            (stop)="store.onStopTurn()"
            (modelChange)="store.onModelChange($event)"
            (thinkingChange)="store.onThinkingChange($event)"
            (stanceChange)="store.stance.set($event)"
            (proposeChange)="store.onProposeChange($event)"
            (linkedRefsChange)="store.onLinkedRefsChange($event)"
            (chatUpdated)="store.onActiveChatUpdated($event)"
            (sendToNote)="store.onSendToNote($event)"
            (createNote)="store.openCreateNoteFromReply($event)"
            (openViz)="store.openFigureFromChat($event)"
            (insertVizInNote)="store.onInsertVizInNote($event)"
          />
        } @else if (store.missingChatId()) {
          <div class="synth-empty">
            <div class="synth-empty-inner">
              @if (store.stageView() !== 'note') {
                <h1>Chat not found</h1>
              } @else {
                <h2>Chat not found</h2>
              }
              <p class="prose muted">
                The chat <code class="mono">{{ store.missingChatId() }}</code> no longer exists or could not be found.
              </p>
              <div class="row empty-btns">
                @if (store.chats().length > 0) {
                  <button type="button" class="primary" (click)="store.openFirstAvailableChat()">Open latest chat</button>
                }
                <button type="button" [disabled]="store.creatingChat()" (click)="store.createBlankChat()">
                  {{ store.creatingChat() ? 'Starting…' : '+ Start a Synth chat' }}
                </button>
              </div>
            </div>
          </div>
        } @else {
          <div class="synth-empty">
            <div class="synth-empty-inner">
              @if (store.stageView() !== 'note') {
                <h1>{{ store.activeProject() ? store.activeProject()!['title'] : 'Synth Sparring' }}</h1>
              } @else {
                <h2>{{ store.activeProject() ? store.activeProject()!['title'] : 'Synth Sparring' }}</h2>
              }
              <p class="prose muted">
                @if (store.activeProject()?.['description']) {
                  {{ store.activeProject()!['description'] }}
                } @else {
                  Synthesize across sources, collections, and reviews — or write and spar alongside your
                  research notes with verbatim citations and zero rigid pipeline.
                }
              </p>
              <div class="row empty-btns">
                <button type="button" class="primary" [disabled]="store.creatingChat()" (click)="store.createBlankChat()">
                  {{ store.creatingChat() ? 'Starting…' : '+ Start a Synth chat' }}
                </button>
                <button type="button" (click)="store.openNotesPane()">Open Notes</button>
              </div>
            </div>
          </div>
        }
      </div>
    </div>
  `,
  styles: [`
    :host { display: flex; flex-direction: column; height: 100%; min-height: 0; min-width: 0; overflow: hidden; }
    .chat-stage-wrap {
      display: flex;
      flex-direction: column;
      height: 100%;
      min-height: 0;
      min-width: 0;
      overflow: hidden;
    }
    .context-bar {
      position: relative;
      display: flex;
      align-items: center;
      gap: 0.45rem;
      padding: 0.45rem 0.85rem;
      border-bottom: 1px solid var(--border);
      background: var(--surface-2);
      flex-wrap: wrap;
    }
    .scope-group, .notes-group { display: inline-flex; align-items: center; gap: 0.32rem; flex-wrap: wrap; }
    .bar-sep { width: 1px; height: 16px; background: var(--border); margin: 0 0.1rem; }
    .muted-badge {
      display: inline-flex;
      align-items: center;
      padding: 0.12rem 0.5rem;
      border-radius: 999px;
      font-size: 0.75rem;
      color: var(--muted);
      background: var(--surface);
      border: 1px solid var(--border);
    }
    .ctx-chip {
      display: inline-flex;
      align-items: center;
      gap: 0.26rem;
      padding: 0.1rem 0.42rem 0.1rem 0.5rem;
      border-radius: 999px;
      font-size: 0.75rem;
      font-weight: 520;
      background: var(--surface);
      color: var(--text);
      border: 1px solid var(--border);
      max-width: 210px;
    }
    .ctx-chip > span:not(.ctx-kind) { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .note-chip { background: var(--accent-soft); border-color: var(--border); color: var(--accent); }
    .chip-open-btn {
      min-height: 0;
      padding: 0;
      border: 0;
      background: transparent;
      color: inherit;
      font: inherit;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      cursor: pointer;
    }
    .chip-open-btn:hover { text-decoration: underline; }
    .ctx-kind { font-size: 0.67rem; text-transform: uppercase; letter-spacing: 0.03em; color: var(--muted); font-weight: 650; }
    .note-chip .ctx-kind { color: var(--accent); opacity: 0.8; }

    .popover-wrap { position: relative; display: inline-block; }
    .popover-panel {
      position: absolute;
      left: 0;
      top: calc(100% + 5px);
      width: 300px;
      max-width: calc(100vw - 2rem);
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      box-shadow: var(--shadow-md);
      z-index: 60;
      overflow: hidden;
      display: flex;
      flex-direction: column;
    }
    .split-stage .popover-wrap { position: static; }
    .split-stage .popover-panel {
      left: 0.65rem;
      right: 0.65rem;
      top: calc(100% + 4px);
      width: auto;
      max-width: min(320px, calc(100% - 1.3rem));
    }
    .popover-head {
      display: flex;
      align-items: center;
      gap: 0.35rem;
      padding: 0.5rem;
      border-bottom: 1px solid var(--border);
      background: var(--bg);
    }
    .popover-search { flex: 1 1 auto; min-height: 28px; font-size: 0.82rem; }
    .popover-body { max-height: 290px; overflow-y: auto; padding: 0.35rem; display: flex; flex-direction: column; gap: 0.35rem; }
    .pop-section { display: flex; flex-direction: column; gap: 2px; }
    .pop-label { font-size: 0.7rem; font-weight: 650; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); padding: 0.25rem 0.45rem 0.1rem; }
    .pop-option {
      display: flex;
      align-items: center;
      justify-content: flex-start;
      gap: 0.45rem;
      width: 100%;
      min-height: 28px;
      padding: 0.25rem 0.5rem;
      border: 0;
      border-radius: var(--radius-sm);
      background: transparent;
      font-size: 0.82rem;
      font-weight: 450;
      text-align: left;
      white-space: normal;
    }
    .pop-option:hover { background: var(--hover); }
    .pop-option.selected { background: var(--accent-soft); color: var(--accent); font-weight: 560; }
    .pop-check { width: 14px; flex: 0 0 14px; font-weight: 700; }
    .pop-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .pop-empty { padding: 0.8rem 0.5rem; text-align: center; font-size: 0.82rem; }

    .save-synth-card {
      border-bottom: 1px solid var(--border);
      background: var(--surface-2);
      padding: 0.7rem 0.95rem;
      display: flex;
      flex-direction: column;
      gap: 0.48rem;
    }
    .save-synth-head { font-size: 0.85rem; }
    .save-synth-form { display: flex; flex-direction: column; gap: 0.5rem; }

    .chat-host {
      flex: 1 1 auto;
      min-height: 0;
      padding: 0.75rem 0.9rem 0.9rem;
      display: flex;
      flex-direction: column;
    }
    .chat-host lk-chat-panel { flex: 1 1 auto; min-height: 0; }

    .synth-empty {
      flex: 1 1 auto;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 2rem;
    }
    .synth-empty-inner {
      max-width: 460px;
      text-align: center;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 0.75rem;
    }
    .synth-empty-inner h1 { font-family: var(--font-read); font-size: 1.55rem; margin: 0; }
    .empty-btns { gap: 0.5rem; }
  `],
})
export class SynthChatStageComponent {
  readonly store = inject(SynthStore);
  readonly chatPanel = viewChild(ChatPanelComponent);
  readonly String = String;
}

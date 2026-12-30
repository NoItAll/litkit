import { Component, inject, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { FocusTrapDirective } from '../../core/focus-trap';
import { ChatPanelComponent } from '../../shared/chat-panel.component';
import { ChatScopeBarComponent } from '../../shared/chat-scope-bar.component';
import { SynthStore } from './synth.store';

@Component({
  selector: 'lk-synth-chat-stage',
  standalone: true,
  imports: [FormsModule, ChatPanelComponent, ChatScopeBarComponent, FocusTrapDirective],
  template: `
    <div class="chat-stage-wrap" [class.split-stage]="store.stageView() === 'split'">
      @if (store.activeChat()) {
        <lk-chat-scope-bar
          mode="synth"
          [splitStage]="store.stageView() === 'split'"
          [scope]="store.activeScope()"
          [scopePopoverOpen]="store.scopePopoverOpen()"
          [notePopoverOpen]="store.notePopoverOpen()"
          [scopeSearch]="store.scopeSearch()"
          [attachNoteSearch]="store.attachNoteSearch()"
          [collections]="store.filteredCollections()"
          [papers]="store.filteredPapers()"
          [codebooks]="store.filteredCodebooks()"
          [studies]="store.filteredStudies()"
          [clusters]="store.filteredClusters()"
          [reviews]="store.filteredReviews()"
          [primaryNote]="store.primaryNote()"
          [extraAttachedNotes]="store.extraAttachedNotes()"
          [attachableNotes]="store.filteredAttachNotes()"
          [sourceLabel]="sourceLabelBound"
          [isPaperInScope]="isPaperInScopeBound"
          [isNoteAttached]="isNoteAttachedBound"
          (toggleScopePopover)="store.toggleScopePopover($event)"
          (closeScopePopover)="store.scopePopoverOpen.set(false)"
          (scopeSearchChange)="store.scopeSearch.set($event)"
          (toggleNotePopover)="store.toggleNotePopover($event)"
          (closeNotePopover)="store.notePopoverOpen.set(false)"
          (attachNoteSearchChange)="store.attachNoteSearch.set($event)"
          (clearAllScope)="store.clearAllPaperScope()"
          (toggleCollection)="store.toggleScopeCollection($event)"
          (removeCollection)="store.removeScopeCollection($event)"
          (toggleSource)="store.toggleScopeSource($event)"
          (removeSource)="store.removeScopeSource($event)"
          (toggleCodebook)="store.toggleScopeCodebook($event)"
          (removeCodebook)="store.removeScopeCodebook($event)"
          (toggleStudy)="store.toggleScopeStudy($event)"
          (removeStudy)="store.removeScopeStudy($event)"
          (toggleCluster)="store.toggleScopeCluster($event)"
          (removeCluster)="store.removeScopeCluster($event)"
          (toggleReview)="store.toggleScopeReview($event)"
          (clearReview)="store.clearScopeReview()"
          (openNote)="store.openNoteInSplit($event)"
          (toggleNote)="store.toggleAttachedNote($event)"
          (detachPrimaryNote)="store.detachPrimaryNote()"
          (detachExtraNote)="store.detachExtraNote($event.id, $event.slug)"
        />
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

  readonly sourceLabelBound = (ref: string) => this.store.sourceLabel(ref);
  readonly isPaperInScopeBound = (p: Record<string, unknown>) => this.store.isPaperInScope(p);
  readonly isNoteAttachedBound = (n: Record<string, unknown>) => this.store.isNoteAttached(n);
}

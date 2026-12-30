import { Component, DestroyRef, ElementRef, HostListener, OnDestroy, computed, effect, inject, input, output, signal, untracked, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ApiService } from '../core/api.service';
import {
  COMPACT_SLASH_OPT,
  type ChatVizEvent,
  type ContextPageChip,
  DEFAULT_SLASH_MODES,
  type SlashModeOption,
  type SlashOptionGroup,
  type SlashOptionKind,
  VIZ_SLASH_OPT,
  extractMsgVizEvents,
  formatMsgRotationNotice,
  formatTokens,
  groupContextPageChips,
  groupSlashModes,
  isPermissionToolError,
  isSubagentTool,
  isVizCommandText,
  parseLeadingSlash,
  parsePageSelectionInput,
  stripVizCommandText,
  toolDetailTitle,
} from '../core/chat-panel-helpers';
import { DRAFT_CHAT_PREFIX, isDraftChatId } from '../core/chat-scope';
import { CiteModalService } from '../core/cite-modal.service';
import { EventsService } from '../core/events.service';
import { formatPageRef } from '../core/page-labels';
import { type ReferenceSuggestion, fetchReferenceSuggestions } from '../core/reference-suggest';
import { ToastService } from '../core/toast.service';
import { capitalize, citedItems, extractError, shortModelName } from '../core/ui-utils';
import { ChatLiveStream, ChatLiveTool, QueuedChatMessage, WorkspaceStateService } from '../core/workspace-state.service';
import { ChatContextPopoverComponent } from './chat-context-popover.component';
import { ChatLinkPopoverComponent } from './chat-link-popover.component';
import { ChatMessageListComponent } from './chat-message-list.component';
import { ChatModelPopoverComponent } from './chat-model-popover.component';
import {
  type ChatLibCollectionOption,
  type ChatLibSourceOption,
  ChatOptionsPopoverComponent,
} from './chat-options-popover.component';
import { ChatPageContextPopoverComponent } from './chat-page-context-popover.component';

export {
  type ContextPageChip,
  type SlashModeOption,
  type SlashOptionGroup,
  type SlashOptionKind,
  groupContextPageChips,
  isPermissionToolError,
  isSubagentTool,
  parsePageSelectionInput,
  toolDetailTitle,
} from '../core/chat-panel-helpers';

export type ChatMenu = 'slash' | 'options' | 'link' | 'pageContext' | 'model' | 'context' | null;

export interface ChatSendEvent {
  content: string;
  model: string;
  smallModel?: string;
  thinking: string;
  stance: string;
  propose: boolean;
  fullSource: boolean;
  searchLibrary: boolean;
  libraryCollections: string[];
  librarySources: string[];
  linkedRefs: string[];
  includeCurrentPage: boolean;
  contextPages: number[];
  includeAnnotations: boolean;
  selectedAnnotationIds: string[] | null;
  selection?: string;
}

export interface LibraryScopeSelection {
  collections: string[];
  sources: string[];
}

interface PendingSend {
  chatId: string;
  originDraftId?: string;
  rawDraft: string;
  content: string;
  stance: string;
  selection?: string;
  prevCount: number;
  sawRunning: boolean;
  stopped?: boolean;
}

@Component({
  selector: 'lk-chat-panel',
  standalone: true,
  imports: [
    FormsModule,
    ChatContextPopoverComponent,
    ChatLinkPopoverComponent,
    ChatMessageListComponent,
    ChatModelPopoverComponent,
    ChatOptionsPopoverComponent,
    ChatPageContextPopoverComponent,
  ],
  template: `
    <div class="chat-shell">
      @if (showContextBar()) {
        <div class="context-bar">
          @for (chip of contextChips(); track $index) {
            <span class="chip">{{ chip }}</span>
          }

          @if (isDocChat()) {
            @if (totalPages() > 0 && currentPage()) {
              <button
                type="button"
                class="chip ctx-toggle-chip"
                [class.ctx-chip-on]="includeCurrentPage()"
                [disabled]="isRunning() || !chat()"
                (click)="toggleIncludeCurrentPage()"
                [title]="includeCurrentPage()
                  ? 'Current page text (' + currentPageLabel() + ') is loaded into chat context — click to turn off'
                  : 'Click to automatically include the text of the current page (' + currentPageLabel() + ') in chat context'"
              >
                {{ includeCurrentPage() ? '✓ ' : '+ ' }}Current page ({{ currentPageLabel() }})
              </button>
            } @else if (totalPages() === 0) {
              <button
                type="button"
                class="chip ctx-toggle-chip"
                [class.ctx-chip-on]="includeCurrentPage()"
                [disabled]="isRunning() || !chat()"
                (click)="toggleIncludeCurrentPage()"
                [title]="includeCurrentPage()
                  ? 'Full document text is loaded into chat context — click to turn off'
                  : 'Click to include document text in chat context'"
              >
                {{ includeCurrentPage() ? '✓ ' : '+ ' }}Document text
              </button>
            }

            @for (chip of contextPageChips(); track chip.key) {
              <span class="chip linked-chip page-chip">
                <span class="page-chip-lbl">{{ chip.label }}</span>
                <button
                  type="button"
                  class="linked-chip-x"
                  [disabled]="isRunning() || !chat()"
                  (click)="removeContextPages(chip.pages)"
                  [attr.aria-label]="'Remove ' + chip.label"
                >
                  ×
                </button>
              </span>
            }

            @if (totalPages() > 0) {
              <button
                type="button"
                class="chip ctx-toggle-chip"
                [class.ctx-chip-on]="pageContextMenuOpen()"
                [attr.aria-expanded]="pageContextMenuOpen()"
                [disabled]="isRunning() || !chat()"
                (click)="togglePageContextMenu($event)"
                title="Load whole pages (e.g. 1, 3-5) or choose annotations for chat context"
              >
                + Pages
              </button>
            }

            @if (annotations().length > 0 || mode() === 'manuscript') {
              @if (includeAnnotations()) {
                <span class="chip linked-chip ann-ctx-chip">
                  <button
                    type="button"
                    class="linked-chip-open"
                    [attr.aria-expanded]="pageContextMenuOpen()"
                    [disabled]="isRunning() || !chat()"
                    (click)="togglePageContextMenu($event)"
                    [title]="mode() === 'manuscript' && annotations().length === 0
                      ? 'Dossier annotations & margin notes are loaded in chat — click × to exclude'
                      : 'Your annotations & notes are loaded in chat — click to choose specific annotations or × to exclude'"
                  >
                    Annotations@if (annotations().length > 0) { ({{ activeAnnotationsCountLabel() }})}
                  </button>
                  <button
                    type="button"
                    class="linked-chip-x"
                    [disabled]="isRunning() || !chat()"
                    (click)="onToggleIncludeAnnotations(false)"
                    aria-label="Exclude annotations from chat"
                    title="Exclude annotations from chat"
                  >
                    ×
                  </button>
                </span>
              } @else {
                <button
                  type="button"
                  class="chip ctx-toggle-chip"
                  [disabled]="isRunning() || !chat()"
                  (click)="onToggleIncludeAnnotations(true)"
                  title="Include your annotations & margin notes in chat context"
                >
                  + Annotations@if (annotations().length > 0) { ({{ annotations().length }})}
                </button>
              }
            }
          }

          @for (ref of visibleLinkedRefs(); track ref) {
            <span class="chip linked-chip">
              <button
                type="button"
                class="linked-chip-open"
                (click)="citeModal.openTarget(ref)"
                [title]="'Inspect ' + ref"
              >
                {{ linkedLabel(ref) }}
              </button>
              <button
                type="button"
                class="linked-chip-x"
                (click)="removeLinkedRef(ref)"
                aria-label="Unlink item"
              >
                ×
              </button>
            </span>
          }
        </div>
      }

      <div class="messages-wrap">
        @if (pageContextMenuOpen() && isDocChat()) {
          <lk-chat-page-context-popover
            [isRunning]="isRunning()"
            [includeCurrentPage]="includeCurrentPage()"
            [totalPages]="totalPages()"
            [currentPage]="currentPage()"
            [currentPageLabel]="currentPageLabel()"
            [pageRangeDraft]="pageRangeDraft()"
            [contextPages]="contextPages()"
            [sortedContextPages]="sortedContextPages()"
            [includeAnnotations]="includeAnnotations()"
            [annotations]="annotations()"
            [annotationsRestricted]="annotationsRestricted()"
            [formatPageChip]="formatPageChipBound"
            [isAnnotationSelected]="isAnnotationSelectedBound"
            [formatAnnotationLoc]="formatAnnotationLocBound"
            (close)="openMenu.set(null)"
            (includeCurrentPageChange)="includeCurrentPageChange.emit($event)"
            (pageRangeDraftChange)="pageRangeDraft.set($event)"
            (addPages)="addPagesFromDraft()"
            (pinCurrentPage)="pinCurrentPage()"
            (addAllPages)="addAllPages()"
            (clearContextPages)="clearContextPages()"
            (removeContextPages)="removeContextPages($event)"
            (toggleIncludeAnnotations)="onToggleIncludeAnnotations($event)"
            (selectAllAnnotations)="selectAllAnnotations()"
            (enableSpecificAnnotations)="enableSpecificAnnotations()"
            (toggleAnnotationId)="toggleAnnotationId($event)"
          />
        }

        <div class="messages" #scrollBox (scroll)="onMessagesScroll()">
          <lk-chat-message-list
            [chatId]="chatId()"
            [mode]="mode()"
            [emptyHint]="emptyHint()"
            [messages]="messages()"
            [messageVizByIndex]="messageVizByIndex()"
            [showInsertVizInNote]="showInsertVizInNote()"
            [mapped]="mapped()"
            [mappedAlso]="mappedAlso()"
            [undoingMessageIndex]="undoingMessageIndex()"
            [isRunning]="isRunning()"
            [streamStatus]="streamStatus()"
            [streamText]="streamText()"
            [streamTools]="streamTools()"
            (sendToNote)="sendToNote.emit($event)"
            (createNote)="createNote.emit($event)"
            (saveFinding)="saveFinding.emit($event)"
            (toggleMap)="toggleMap($event.msg, $event.cited)"
            (undoSession)="undoChatSession($event.msg, $event.index)"
            (copyMessage)="copyMessage($event)"
            (openChatViz)="onOpenChatViz($event)"
            (insertVizInNote)="insertVizInNote.emit($event)"
            (linkVizToChat)="onLinkVizToChat($event)"
          />
        </div>
      </div>

      <div class="composer">
        @if (slashMenuVisible() && groupedSlashModes().length > 0) {
          <div
            class="slash-menu"
            role="listbox"
            aria-label="Chat modes, subagents, and commands"
          >
            @for (grp of groupedSlashModes(); track grp.kind) {
              <div class="slash-group" role="group" [attr.aria-label]="grp.label">
                <div class="slash-group-hdr">{{ grp.label }}</div>
                @for (entry of grp.items; track entry.opt.key) {
                  @let opt = entry.opt;
                  <button
                    type="button"
                    class="slash-opt"
                    role="option"
                    [attr.aria-selected]="entry.flatIndex === slashIndex()"
                    [class.selected]="entry.flatIndex === slashIndex()"
                    [class.active-mode]="opt.kind === 'mode' && normalizedStance() === opt.key"
                    (mousedown)="$event.preventDefault()"
                    (click)="pickSlashMode(opt)"
                  >
                    <span
                      class="slash-cmd mono"
                      [class.slash-cmd-subagent]="opt.kind === 'subagent'"
                      [class.slash-cmd-command]="opt.kind === 'command'"
                    >{{ opt.command }}</span>
                    <span class="slash-lbl">{{ opt.label }}</span>
                    <span class="slash-hint muted">{{ opt.hint }}</span>
                  </button>
                }
              </div>
            }
          </div>
        }

        @if (linkMenuOpen()) {
          <lk-chat-link-popover
            [query]="linkQuery()"
            [kindFilter]="linkKindFilter()"
            [linkKinds]="linkKinds"
            [loading]="linkLoading()"
            [suggestions]="linkSuggestions()"
            [linkedRefs]="linkedRefs()"
            (queryChange)="onLinkQueryChange($event)"
            (kindFilterChange)="setLinkKindFilter($event)"
            (toggleRef)="toggleLinkedRef($event)"
            (close)="openMenu.set(null)"
          />
        }

        @if (optionsMenuOpen() && mode() !== 'grading') {
          <lk-chat-options-popover
            [mode]="optionsPopoverMode()"
            [isRunning]="isRunning()"
            [searchLibrary]="searchLibrary()"
            [libraryRestricted]="libraryRestricted()"
            [libScopeLoading]="libScopeLoading()"
            [collectionOptions]="libCollectionOptions()"
            [libraryCollections]="libraryCollections()"
            [libSourceQuery]="libSourceQuery()"
            [filteredSources]="filteredLibSources()"
            [librarySources]="librarySources()"
            [fullSource]="fullSource()"
            [secondaryBriefModelLabel]="secondaryBriefModelLabel()"
            [propose]="propose()"
            (close)="openMenu.set(null)"
            (toggleSearchLibrary)="onToggleSearchLibrary($event)"
            (setLibraryAll)="setLibraryAll()"
            (enableLibraryRestrict)="enableLibraryRestrict()"
            (toggleCollection)="toggleLibraryCollection($event)"
            (libSourceQueryChange)="libSourceQuery.set($event)"
            (toggleSource)="toggleLibrarySource($event)"
            (fullSourceChange)="fullSourceChange.emit($event)"
            (togglePropose)="onTogglePropose($event)"
          />
        }

        @if (contextMenuOpen() && contextUsage(); as cu) {
          <lk-chat-context-popover
            [usage]="cu"
            [sourceLabel]="contextSourceLabel(cu)"
            [canCompact]="canCompact()"
            [compacting]="compacting()"
            (close)="openMenu.set(null)"
            (compact)="compactChat()"
          />
        }

        @if (modelMenuOpen()) {
          <lk-chat-model-popover
            [selectedModel]="selectedModel()"
            [smallModel]="smallModel()"
            [smallModelPlaceholder]="smallModelPlaceholder()"
            [workspaceSmallModel]="workspaceSmallModel()"
            [effectiveModelId]="effectiveModelId()"
            [isDocChat]="isDocChat()"
            [fullSource]="fullSource()"
            [effectiveModelUnavailable]="effectiveModelUnavailable()"
            [effectiveSmallModelUnavailable]="effectiveSmallModelUnavailable()"
            [availableVariants]="availableVariants()"
            [effectiveThinkingValue]="effectiveThinkingValue()"
            [hasMessages]="messages().length > 0"
            [isRunning]="isRunning()"
            [syncRev]="syncRev()"
            [formatVariant]="formatVariantBound"
            (close)="openMenu.set(null)"
            (modelSelected)="onModelSelected($event)"
            (smallModelSelected)="onSmallModelSelected($event)"
            (thinkingSelected)="thinkingChange.emit($event)"
          />
        }

        @if (sendError()) {
          <div class="send-error-banner" role="alert">
            <span>{{ sendError() }}</span>
            <button type="button" class="ghost sm" (click)="dismissSendError()" aria-label="Dismiss error">×</button>
          </div>
        }

        @if (queuedMessages().length > 0) {
          <div class="queue-tray" role="region" aria-label="Queued chat messages">
            <div class="queue-tray-head">
              <span class="queue-tray-title">
                Queued ({{ queuedMessages().length }})@if (queuePaused()) { <span class="queue-paused-tag">Paused</span>}
              </span>
              <div class="queue-tray-actions">
                @if (queuePaused() || !isRunning()) {
                  <button
                    type="button"
                    class="ghost sm queue-act-btn"
                    [disabled]="isRunning()"
                    (click)="resumeQueue()"
                    title="Send the next queued message now"
                  >
                    Send next
                  </button>
                }
                <button
                  type="button"
                  class="ghost sm queue-act-btn"
                  (click)="clearQueue()"
                  title="Remove all queued messages"
                >
                  Clear
                </button>
              </div>
            </div>
            <ul class="queue-list">
              @for (q of queuedMessages(); track q.id; let idx = $index) {
                <li class="queue-item">
                  <span class="queue-idx mono muted">{{ idx + 1 }}.</span>
                  <span class="queue-text" [title]="q.rawDraft">
                    @if (isVizCommandText(q.content)) {
                      <span class="slash-bubble-tag queue-stance subagent-tag" title="Invokes the visualizer subagent">Subagent · /viz</span>
                    }
                    @if (q.stance && q.stance !== 'discuss' && q.stance !== 'ask') {
                      <span class="stance-tag slash-bubble-tag queue-stance mode-tag" title="Discussion mode">Mode · /{{ q.stance }}</span>
                    }
                    <span>{{ isVizCommandText(q.content) ? stripVizCommandText(q.content) : q.content }}</span>
                  </span>
                  <div class="queue-item-btns">
                    <button
                      type="button"
                      class="ghost sm queue-item-btn"
                      (click)="editQueuedMessage(q)"
                      title="Move back into composer to edit"
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      class="ghost sm queue-item-btn"
                      (click)="removeQueuedMessage(q.id)"
                      aria-label="Remove queued message"
                      title="Remove from queue"
                    >
                      ×
                    </button>
                  </div>
                </li>
              }
            </ul>
          </div>
        }

        @if (chat() && activeOptionsCount() > 0) {
          <div class="active-options-bar" role="group" aria-label="Active chat options">
            @if ((mode() === 'reader' || mode() === 'manuscript') && fullSource()) {
              <span class="active-opt-chip active-opt-warn">
                <button
                  type="button"
                  class="active-opt-open"
                  [disabled]="isRunning() || !chat()"
                  (click)="toggleOptionsMenu($event)"
                  [title]="'Full source brief is active — pre-summarizes full document text with ' + secondaryBriefModelLabel() + ' (slower). Click to view options or × to disable.'"
                >
                  ⚠ Full source (slow)@if (smallModel().trim()) { · {{ shortModel(smallModel()) }}}
                </button>
                <button
                  type="button"
                  class="active-opt-x"
                  [disabled]="isRunning() || !chat()"
                  (click)="fullSourceChange.emit(false)"
                  aria-label="Disable full source brief"
                >
                  ×
                </button>
              </span>
            }

            @if (propose()) {
              <span class="active-opt-chip active-opt-propose">
                <button
                  type="button"
                  class="active-opt-open"
                  [disabled]="isRunning() || !chat()"
                  (click)="toggleOptionsMenu($event)"
                  [title]="mode() === 'manuscript'
                    ? 'AI annotations & review notes enabled — agent can add annotations & review notes. Click to view options or × to disable.'
                    : 'Proposals enabled — agent can propose grounded findings, annotations, and AI notes. Click to view options or × to disable.'"
                >
                  {{ mode() === 'manuscript' ? 'Annotations & Review Notes on' : 'Propose on' }}
                </button>
                <button
                  type="button"
                  class="active-opt-x"
                  [disabled]="isRunning() || !chat()"
                  (click)="onTogglePropose(false)"
                  [attr.aria-label]="mode() === 'manuscript' ? 'Disable AI annotations & review notes' : 'Disable proposals'"
                >
                  ×
                </button>
              </span>
            }

            @if ((mode() === 'reader' || mode() === 'manuscript') && searchLibrary()) {
              <span class="active-opt-chip">
                <button
                  type="button"
                  class="active-opt-open"
                  [disabled]="isRunning() || !chat()"
                  (click)="toggleOptionsMenu($event)"
                  title="Edit library search scope"
                >
                  {{ librarySummary() }}
                </button>
                <button
                  type="button"
                  class="active-opt-x"
                  [disabled]="isRunning() || !chat()"
                  (click)="onToggleSearchLibrary(false)"
                  aria-label="Disable library search"
                >
                  ×
                </button>
              </span>
            }
          </div>
        }

        <textarea
          #draftInput
          [ngModel]="draft()"
          (ngModelChange)="onDraftInput($event)"
          name="chatDraft"
          rows="2"
          [placeholder]="composerPlaceholder()"
          [disabled]="!chat()"
          (keydown)="onKeydown($event)"
        ></textarea>
        <div class="toolbar">
          <div class="toolbar-left">
            <button
              type="button"
              class="pill mode-trigger"
              [class.active]="normalizedStance() !== 'discuss' || slashButtonOpen()"
              [attr.aria-expanded]="slashMenuVisible()"
              [disabled]="!chat()"
              (click)="toggleSlashMenu($event)"
              [title]="mode() === 'grading'
                ? 'Discussion modes, subagents (/viz) & commands (/compact) — or type / in chat'
                : mode() === 'manuscript'
                  ? 'Discussion modes, subagents (/viz) & chat commands — or type / in chat'
                  : 'Discussion modes, subagents (/viz) & commands (/compact) — or type / in chat'"
            >
              <span class="mono">/</span> {{ activeModeLabel() }} <span class="caret">▾</span>
            </button>

            @if (showLinkButton()) {
              <button
                type="button"
                class="pill"
                [class.active]="linkMenuOpen() || visibleLinkedRefs().length > 0"
                [attr.aria-expanded]="linkMenuOpen()"
                [disabled]="isRunning() || !chat()"
                (click)="toggleLinkMenu($event)"
                title="Link sources, findings, syntheses, reviews, notes, or collections into this chat"
              >
                + Link@if (visibleLinkedRefs().length > 0) { ({{ visibleLinkedRefs().length }})}
              </button>
            }

            @if (mode() !== 'grading') {
              <button
                type="button"
                class="pill options-trigger"
                [class.active]="optionsMenuOpen() || activeOptionsCount() > 0"
                [class.options-warn]="hasSlowOption()"
                [attr.aria-expanded]="optionsMenuOpen()"
                [disabled]="isRunning() || !chat()"
                (click)="toggleOptionsMenu($event)"
                [title]="mode() === 'synth'
                  ? 'Chat options (proposals)'
                  : mode() === 'manuscript'
                    ? 'Chat options (library search, full source brief, annotations & review notes)'
                    : 'Chat options (library search, full source brief, proposals)'"
              >
                <span>Options</span>
                @if (activeOptionsCount() > 0) {
                  <span class="opt-count-badge">{{ activeOptionsCount() }}</span>
                }
                <span class="caret">▾</span>
              </button>
            }
          </div>

          <div class="toolbar-right">
            @if (contextUsage(); as cu) {
              <button
                type="button"
                class="pill ctx-trigger mono"
                [class.active]="contextMenuOpen()"
                [class.ctx-warn]="cu.level === 'warn'"
                [class.ctx-danger]="cu.level === 'danger'"
                [attr.aria-expanded]="contextMenuOpen()"
                (click)="toggleContextMenu($event)"
                [title]="cu.title"
              >
                {{ cu.label }}
              </button>
            }
            @if (hasSessionHistory()) {
              <button
                type="button"
                class="pill compact-trigger"
                [disabled]="!canCompact()"
                (click)="compactChat()"
                title="Compact current chat history using OpenCode (or type /compact)"
              >
                {{ compacting() ? 'Compacting…' : 'Compact' }}
              </button>
            }
            <button
              type="button"
              class="pill model-trigger"
              [class.active]="modelMenuOpen() || hasSecondaryOverride()"
              [attr.aria-expanded]="modelMenuOpen()"
              [disabled]="isRunning() || !chat()"
              (click)="toggleModelMenu($event)"
              [title]="modelTriggerTitle()"
            >
              <span class="options-lbl">{{ compactModelLabel() }}</span>
              @if (hasSecondaryOverride()) {
                <span class="sec-override-tag" aria-label="Secondary LLM override active">2nd</span>
              }
              <span class="caret">▾</span>
            </button>
            @if (isRunning()) {
              <button
                type="button"
                class="primary sm"
                [disabled]="!draft().trim() || !chat()"
                (click)="submit()"
                title="Enqueue this follow-up message to send automatically once the current reply finishes"
              >
                Queue
              </button>
              <button type="button" class="danger sm" (click)="onStop()">Stop</button>
            } @else {
              <button type="button" class="primary sm" [disabled]="!draft().trim() || !chat()" (click)="submit()">Send</button>
            }
          </div>
        </div>
      </div>
    </div>
  `,
  styles: [`
    :host { display: flex; flex-direction: column; height: 100%; min-height: 0; }
    .chat-shell {
      display: flex;
      flex-direction: column;
      height: 100%;
      min-height: 0;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      overflow: hidden;
    }
    .context-bar {
      display: flex;
      flex-wrap: wrap;
      gap: 0.35rem;
      padding: 0.5rem 0.85rem;
      border-bottom: 1px solid var(--border);
      background: var(--surface-2);
    }
    .messages-wrap {
      position: relative;
      flex: 1 1 auto;
      min-height: 0;
      display: flex;
      flex-direction: column;
    }
    .messages {
      flex: 1 1 auto;
      min-height: 0;
      overflow-y: auto;
      padding: 1rem 1.15rem;
      display: flex;
      flex-direction: column;
      gap: 0.95rem;
    }
    .slash-bubble-tag {
      display: inline-flex;
      align-items: center;
      padding: 0.04rem 0.38rem;
      border-radius: 999px;
      font-family: var(--font-mono);
      font-size: 0.69rem;
      font-weight: 650;
      line-height: 1.35;
      margin-bottom: 0;
    }
    .slash-bubble-tag.mode-tag {
      background: var(--surface);
      color: var(--accent);
      border: 1px solid var(--border);
    }
    .slash-bubble-tag.subagent-tag {
      background: var(--ai-bg);
      color: var(--ai-fg);
    }
    .composer {
      position: relative;
      border-top: 1px solid var(--border);
      background: var(--surface-2);
      padding: 0.6rem 0.75rem;
      display: flex;
      flex-direction: column;
      gap: 0.45rem;
    }
    .slash-menu {
      position: absolute;
      left: 0.75rem;
      right: 0.75rem;
      bottom: calc(100% + 4px);
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      box-shadow: var(--shadow-md);
      padding: 4px;
      z-index: 40;
      display: flex;
      flex-direction: column;
      gap: 4px;
      max-height: 290px;
      overflow-y: auto;
    }
    .slash-group {
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .slash-group + .slash-group {
      padding-top: 4px;
      border-top: 1px solid var(--border);
    }
    .slash-group-hdr {
      padding: 0.14rem 0.55rem 0.1rem;
      font-size: 0.68rem;
      font-weight: 680;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--muted);
      user-select: none;
    }
    .slash-opt {
      display: grid;
      grid-template-columns: auto auto minmax(0, 1fr);
      align-items: baseline;
      gap: 0.45rem;
      width: 100%;
      min-height: 30px;
      padding: 0.32rem 0.55rem;
      border: 0;
      border-radius: var(--radius-sm);
      background: transparent;
      text-align: left;
      font-size: 0.82rem;
      overflow: hidden;
    }
    .slash-opt:hover, .slash-opt.selected { background: var(--accent-soft); }
    .slash-opt.active-mode .slash-cmd { text-decoration: underline; }
    .slash-cmd { font-weight: 650; color: var(--accent); font-size: 0.8rem; white-space: nowrap; }
    .slash-cmd-subagent { color: var(--ai-fg); }
    .slash-cmd-command { color: var(--text); }
    .slash-lbl { font-weight: 560; color: var(--text); white-space: nowrap; }
    .slash-hint { font-size: 0.76rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .composer textarea {
      width: 100%;
      min-height: 54px;
      max-height: 180px;
      background: var(--surface);
      resize: none;
    }
    .toolbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.4rem;
      flex-wrap: wrap;
    }
    .toolbar-left {
      display: flex;
      align-items: center;
      gap: 0.3rem;
      flex-wrap: wrap;
      min-width: 0;
    }
    .toolbar-right {
      display: flex;
      align-items: center;
      gap: 0.35rem;
      margin-left: auto;
    }
    .mode-trigger { gap: 0.22rem; }
    .caret { font-size: 0.7rem; opacity: 0.7; }
    .options-trigger {
      gap: 0.25rem;
    }
    .options-trigger.options-warn {
      background: var(--warn-bg);
      color: var(--warn-fg);
      border-color: var(--warn-fg);
    }
    .opt-count-badge {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 16px;
      height: 16px;
      padding: 0 0.28rem;
      border-radius: 999px;
      background: var(--accent);
      color: var(--accent-ink);
      font-size: 0.68rem;
      font-weight: 700;
      line-height: 1;
    }
    .options-trigger.options-warn .opt-count-badge {
      background: var(--warn-fg);
      color: var(--surface);
    }
    .model-trigger {
      gap: 0.25rem;
      max-width: 205px;
    }
    .sec-override-tag {
      flex: 0 0 auto;
      padding: 0.02rem 0.3rem;
      border-radius: 999px;
      background: var(--accent);
      color: var(--accent-ink);
      font-size: 0.65rem;
      font-weight: 700;
      line-height: 1.3;
    }
    .opt-sec-meta {
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      gap: 0.35rem;
    }
    .options-lbl {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-size: 0.76rem;
    }
    .active-options-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.3rem;
    }
    .active-opt-chip {
      display: inline-flex;
      align-items: center;
      gap: 0.15rem;
      padding: 0.14rem 0.3rem 0.14rem 0.52rem;
      border-radius: 999px;
      background: var(--accent-soft);
      color: var(--accent);
      border: 1px solid var(--border);
      font-size: 0.74rem;
      font-weight: 560;
      max-width: 260px;
    }
    .active-opt-warn {
      background: var(--warn-bg);
      color: var(--warn-fg);
      border-color: var(--warn-fg);
    }
    .active-opt-propose {
      background: var(--ai-bg);
      color: var(--ai-fg);
      border-color: var(--ai-fg);
    }
    .active-opt-open, .active-opt-lbl {
      min-height: 0;
      padding: 0;
      border: 0;
      background: transparent;
      color: inherit;
      font-size: inherit;
      font-weight: inherit;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .active-opt-open:not(:disabled):hover { text-decoration: underline; background: transparent; }
    .active-opt-x {
      min-height: 16px;
      min-width: 16px;
      padding: 0;
      border: 0;
      border-radius: 50%;
      background: transparent;
      color: currentColor;
      opacity: 0.72;
      font-size: 0.82rem;
      line-height: 1;
    }
    .active-opt-x:not(:disabled):hover { opacity: 1; color: var(--danger-fg); background: var(--danger-bg); }
    .send-error-banner {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;
      padding: 0.4rem 0.6rem;
      border: 1px solid var(--danger);
      border-radius: var(--radius-sm);
      background: var(--danger-bg);
      color: var(--danger-fg);
      font-size: 0.8rem;
      line-height: 1.35;
    }
    .queue-tray {
      display: flex;
      flex-direction: column;
      gap: 0.25rem;
      padding: 0.35rem 0.5rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface);
      font-size: 0.78rem;
    }
    .queue-tray-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.4rem;
    }
    .queue-tray-title {
      font-weight: 620;
      color: var(--muted);
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
    }
    .queue-paused-tag {
      padding: 0.02rem 0.35rem;
      border-radius: 999px;
      background: var(--warn-bg);
      color: var(--warn-fg);
      font-size: 0.7rem;
      font-weight: 600;
    }
    .queue-tray-actions {
      display: inline-flex;
      align-items: center;
      gap: 0.2rem;
    }
    .queue-act-btn, .queue-item-btn {
      min-height: 22px;
      padding: 0.08rem 0.38rem;
      font-size: 0.73rem;
    }
    .queue-list {
      list-style: none;
      margin: 0;
      padding: 0;
      display: flex;
      flex-direction: column;
      gap: 0.2rem;
      max-height: 112px;
      overflow-y: auto;
    }
    .queue-item {
      display: flex;
      align-items: center;
      gap: 0.35rem;
      padding: 0.2rem 0.3rem;
      border-radius: var(--radius-sm);
      background: var(--surface-2);
    }
    .queue-idx { font-size: 0.72rem; flex: 0 0 auto; }
    .queue-text {
      flex: 1 1 auto;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--text);
    }
    .queue-stance { margin-bottom: 0; margin-right: 0.3rem; }
    .queue-item-btns {
      display: inline-flex;
      align-items: center;
      gap: 0.15rem;
      flex: 0 0 auto;
    }
    .linked-chip {
      display: inline-flex;
      align-items: center;
      gap: 0.2rem;
      padding: 0.1rem 0.35rem 0.1rem 0.5rem;
      background: var(--accent-soft);
      color: var(--accent);
      border-color: var(--border);
      max-width: 220px;
    }
    .linked-chip-open {
      min-height: 0;
      padding: 0;
      border: 0;
      background: transparent;
      color: inherit;
      font-size: 0.76rem;
      font-weight: 550;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      max-width: 180px;
    }
    .linked-chip-open:hover { text-decoration: underline; background: transparent; }
    .linked-chip-x {
      min-height: 16px;
      min-width: 16px;
      padding: 0;
      border: 0;
      border-radius: 50%;
      background: transparent;
      color: var(--muted);
      font-size: 0.82rem;
      line-height: 1;
    }
    .linked-chip-x:hover { color: var(--danger-fg); background: var(--danger-bg); }
    .ctx-trigger { font-size: 0.72rem; padding: 0.15rem 0.45rem; color: var(--muted); }
    .ctx-trigger.ctx-warn { color: var(--warn-fg, #b45309); border-color: var(--warn-border, rgba(217, 119, 6, 0.45)); }
    .ctx-trigger.ctx-danger { color: var(--danger-fg); border-color: var(--danger-fg); background: var(--danger-bg); }
    .compact-trigger { font-size: 0.72rem; padding: 0.15rem 0.45rem; }
    .ctx-toggle-chip {
      cursor: pointer;
      border-style: dashed;
      background: var(--surface);
      color: var(--muted);
      font-size: 0.75rem;
      min-height: 22px;
      padding: 0.08rem 0.48rem;
    }
    .ctx-toggle-chip:not(:disabled):hover {
      border-color: var(--accent);
      color: var(--accent);
      background: var(--accent-soft);
    }
    .ctx-toggle-chip.ctx-chip-on {
      border-style: solid;
      border-color: var(--accent);
      background: var(--accent-soft);
      color: var(--accent);
      font-weight: 560;
    }
    .page-chip { max-width: 150px; }
    .page-chip-lbl { font-size: 0.75rem; font-weight: 550; white-space: nowrap; }
    .ann-ctx-chip { background: var(--surface); color: var(--text); border-color: var(--border-strong); }
  `],
})
export class ChatPanelComponent implements OnDestroy {
  private readonly api = inject(ApiService);
  readonly citeModal = inject(CiteModalService);
  private readonly events = inject(EventsService);
  private readonly ws = inject(WorkspaceStateService);
  private readonly toast = inject(ToastService);
  readonly String = String;
  readonly Math = Math;

  readonly chat = input<Record<string, unknown> | null>(null);
  readonly mode = input<'reader' | 'synth' | 'manuscript' | 'grading'>('synth');
  readonly optionsPopoverMode = computed<'reader' | 'synth' | 'manuscript'>(() => {
    const m = this.mode();
    return m === 'grading' ? 'synth' : m;
  });
  readonly selectedModel = input<string>('');
  readonly smallModel = input<string>('');
  readonly thinking = input<string>('');
  readonly syncRev = input<number>(0);
  readonly stance = input<string>('discuss');
  readonly propose = input<boolean>(false);
  readonly fullSource = input<boolean>(false);
  readonly searchLibrary = input<boolean>(false);
  readonly libraryCollections = input<string[]>([]);
  readonly librarySources = input<string[]>([]);
  readonly excludeSourceId = input<string>('');
  readonly sending = input<boolean>(false);
  readonly contextChips = input<string[]>([]);
  readonly linkedRefs = input<string[]>([]);
  readonly selection = input<string>('');
  readonly emptyHint = input<string>('');
  readonly currentPage = input<number | null>(null);
  readonly totalPages = input<number>(0);
  readonly pageLabels = input<string[]>([]);
  readonly annotations = input<Record<string, unknown>[]>([]);
  readonly includeCurrentPage = input<boolean>(false);
  readonly contextPages = input<number[]>([]);
  readonly includeAnnotations = input<boolean>(true);
  readonly selectedAnnotationIds = input<string[] | null>(null);

  readonly send = output<ChatSendEvent>();
  readonly stop = output<void>();
  readonly selectionConsumed = output<void>();
  readonly modelChange = output<string>();
  readonly smallModelChange = output<string>();
  readonly thinkingChange = output<string>();
  readonly stanceChange = output<string>();
  readonly proposeChange = output<boolean>();
  readonly fullSourceChange = output<boolean>();
  readonly searchLibraryChange = output<boolean>();
  readonly libraryScopeChange = output<LibraryScopeSelection>();
  readonly linkedRefsChange = output<string[]>();
  readonly includeCurrentPageChange = output<boolean>();
  readonly contextPagesChange = output<number[]>();
  readonly includeAnnotationsChange = output<boolean>();
  readonly selectedAnnotationIdsChange = output<string[] | null>();
  readonly chatUpdated = output<Record<string, unknown>>();
  readonly sendToNote = output<string>();
  readonly createNote = output<string>();
  readonly saveFinding = output<string>();
  readonly openViz = output<string>();
  readonly insertVizInNote = output<string>();
  readonly showInsertVizInNote = input<boolean>(false);

  readonly scrollBox = viewChild<ElementRef<HTMLElement>>('scrollBox');
  readonly draftInput = viewChild<ElementRef<HTMLTextAreaElement>>('draftInput');

  readonly draft = signal('');
  readonly sendError = computed<string>(() => {
    const cid = this.chatId();
    return cid ? (this.ws.chatErrors()[cid] ?? '') : '';
  });
  readonly citedItems = citedItems;
  /** The reply whose citations are drawn as a map. */
  readonly mapped = signal<Record<string, unknown> | null>(null);
  readonly mappedAlso = signal<string[]>([]);
  readonly openMenu = signal<ChatMenu>(null);
  readonly slashIndex = signal(0);

  private menuAccessor(key: Exclude<ChatMenu, null>) {
    const c = computed(() => this.openMenu() === key);
    return Object.assign(c, {
      set: (v: boolean) => this.openMenu.set(v ? key : (this.openMenu() === key ? null : this.openMenu())),
      update: (fn: (cur: boolean) => boolean) => {
        const next = fn(this.openMenu() === key);
        this.openMenu.set(next ? key : (this.openMenu() === key ? null : this.openMenu()));
      },
    });
  }

  readonly slashButtonOpen = this.menuAccessor('slash');
  readonly linkMenuOpen = this.menuAccessor('link');
  readonly optionsMenuOpen = this.menuAccessor('options');
  readonly modelMenuOpen = this.menuAccessor('model');
  readonly contextMenuOpen = this.menuAccessor('context');
  readonly pageContextMenuOpen = this.menuAccessor('pageContext');

  readonly formatPageChipBound = (pg: number): string => this.formatPageChip(pg);
  readonly isAnnotationSelectedBound = (id: string): boolean => this.isAnnotationSelected(id);
  readonly formatAnnotationLocBound = (ann: Record<string, unknown>): string => this.formatAnnotationLoc(ann);
  readonly formatVariantBound = (v: string): string => this.formatVariant(v);

  readonly pageRangeDraft = signal('');
  readonly annPickerOpen = signal(false);
  private readonly compactingChatIds = signal<Set<string>>(new Set());
  readonly compacting = computed<boolean>(() => {
    const cid = this.chatId();
    return Boolean(cid && this.compactingChatIds().has(cid));
  });
  readonly restrictPickerOpen = signal(false);
  readonly libScopeLoading = signal(false);
  readonly libCollectionOptions = signal<ChatLibCollectionOption[]>([]);
  readonly libSourceOptions = signal<ChatLibSourceOption[]>([]);
  readonly libSourceQuery = signal('');
  private libOptionsLoaded = false;
  private libOptionsInFlight = false;
  private libOptionsFailed = false;
  readonly linkQuery = signal('');
  readonly linkKindFilter = signal('');
  readonly linkSuggestions = signal<ReferenceSuggestion[]>([]);
  readonly linkLoading = signal(false);
  private readonly labelCache = signal<Record<string, string>>({});
  private readonly syncedChatOverride = signal<Record<string, unknown> | null>(null);
  private syncedOverrideFromBase: Record<string, unknown> | null = null;
  readonly undoingMessageIndex = signal<number | null>(null);
  private linkTimer: ReturnType<typeof setTimeout> | null = null;
  private reconcilePollTimer: ReturnType<typeof setTimeout> | null = null;
  private linkReqSeq = 0;
  private reconcileSeq = 0;
  private stickToBottom = true;
  private readonly pendingSends = signal<Map<string, PendingSend>>(new Map());
  private readonly prevSendingByChat = new Map<string, boolean>();
  private lastChatId = '';
  private drainScheduledFor = '';

  private getPendingSend(chatId: string): PendingSend | null {
    return chatId ? (this.pendingSends().get(chatId) ?? null) : null;
  }

  private setPendingSend(chatId: string, token: PendingSend | null): void {
    if (!chatId) return;
    this.pendingSends.update((map) => {
      const next = new Map(map);
      if (token) next.set(chatId, token);
      else next.delete(chatId);
      return next;
    });
  }

  private readonly currentPendingSend = computed<PendingSend | null>(() => this.getPendingSend(this.chatId()));

  toggleMap(message: Record<string, unknown>, cited: string[]): void {
    this.mappedAlso.set(cited.slice(1));
    this.mapped.update((cur) => (cur === message ? null : message));
  }

  readonly linkKinds = [
    { key: '', label: 'All' },
    { key: 'paper', label: 'Sources' },
    { key: 'finding', label: 'Findings' },
    { key: 'synth', label: 'Syntheses' },
    { key: 'rq', label: 'RQs' },
    { key: 'review', label: 'Reviews' },
    { key: 'note', label: 'Notes' },
    { key: 'collection', label: 'Collections' },
  ];

  readonly chatId = computed<string>(() => {
    const ch = this.chat();
    if (!ch) return '';
    const raw = String(ch['id'] ?? '').trim();
    return raw || (ch['_draft'] ? DRAFT_CHAT_PREFIX : '');
  });

  private hasChatCaughtUp(base: Record<string, unknown> | null, ov: Record<string, unknown>): boolean {
    if (!base || String(base['id'] ?? '') !== String(ov['id'] ?? '')) return false;
    if (base === ov) return true;
    if (this.syncedOverrideFromBase !== null && base === this.syncedOverrideFromBase) return false;
    const baseMsgs = (base['messages'] as Record<string, unknown>[] | undefined) ?? [];
    const ovMsgs = (ov['messages'] as Record<string, unknown>[] | undefined) ?? [];
    if (baseMsgs.length > ovMsgs.length) return true;
    if (baseMsgs.length < ovMsgs.length) return false;
    if (Boolean(base['running']) && !Boolean(ov['running'])) return false;
    return String(base['updated_at'] ?? '') >= String(ov['updated_at'] ?? '');
  }

  readonly effectiveChat = computed<Record<string, unknown> | null>(() => {
    const base = this.chat();
    const ov = this.syncedChatOverride();
    if (!base || !ov || String(ov['id'] ?? '') !== String(base['id'] ?? '')) return base;
    return this.hasChatCaughtUp(base, ov) ? base : ov;
  });

  readonly isDocChat = computed<boolean>(() => this.mode() === 'reader' || this.mode() === 'manuscript');

  readonly sortedContextPages = computed<number[]>(() => {
    const maxPg = this.totalPages();
    const uniq = new Set<number>();
    for (const p of this.contextPages()) {
      if (Number.isInteger(p) && p >= 1 && (maxPg <= 0 || p <= maxPg)) uniq.add(p);
    }
    return Array.from(uniq).sort((a, b) => a - b);
  });

  readonly contextPageChips = computed<ContextPageChip[]>(() =>
    groupContextPageChips(this.sortedContextPages(), (pg) => this.formatPageChip(pg)),
  );

  readonly currentPageLabel = computed<string>(() => {
    const pg = this.currentPage();
    if (!pg) return '';
    return this.formatPageChip(pg);
  });

  readonly annotationsRestricted = computed<boolean>(
    () => this.annPickerOpen() || this.selectedAnnotationIds() !== null,
  );

  readonly activeAnnotationsCountLabel = computed<string>(() => {
    const total = this.annotations().length;
    const sel = this.selectedAnnotationIds();
    if (sel === null) return String(total);
    const valid = new Set(this.annotations().map((a) => String(a['id'] ?? '')));
    const count = sel.filter((id) => valid.has(id)).length;
    return `${count}/${total}`;
  });

  readonly showContextBar = computed<boolean>(() => {
    if (this.contextChips().length > 0 || this.visibleLinkedRefs().length > 0) return true;
    return this.isDocChat() && Boolean(this.chat());
  });

  readonly liveStream = computed<ChatLiveStream | null>(() => {
    const cid = this.chatId();
    return cid && !isDraftChatId(cid) ? this.ws.activeChatStream(cid) : null;
  });

  readonly isRunning = computed<boolean>(() => {
    if (this.sending() || this.compacting()) return true;
    const ch = this.effectiveChat();
    if (ch && Boolean(ch['running'])) return true;
    const cid = this.chatId();
    if (cid && !isDraftChatId(cid) && this.ws.activeChatIds().includes(cid)) return true;
    return Boolean(this.liveStream()?.running);
  });

  readonly hasSessionHistory = computed<boolean>(() => {
    const ch = this.effectiveChat();
    if (!ch || !String(ch['session_id'] ?? '').trim()) return false;
    return this.messages().some((m) => m['role'] === 'user' || m['role'] === 'assistant');
  });

  readonly canCompact = computed<boolean>(() => this.hasSessionHistory() && !this.isRunning() && !this.compacting());

  readonly streamText = computed<string>(() => this.liveStream()?.text ?? '');
  readonly streamTools = computed<ChatLiveTool[]>(() => this.liveStream()?.tools ?? []);
  readonly streamStatus = computed<string>(() => this.liveStream()?.status ?? (this.isRunning() ? 'Thinking…' : ''));
  readonly streamPermissionErrorCount = computed<number>(
    () => this.streamTools().filter((t) => isPermissionToolError(t)).length,
  );
  readonly streamFailedToolCount = computed<number>(
    () => this.streamTools().filter((t) => t.status === 'error').length,
  );
  readonly streamWaitingPermCount = computed<number>(
    () => this.streamTools().filter((t) => t.status === 'waiting').length,
  );

  readonly availableVariants = computed<string[]>(() => this.ws.modelVariants(this.selectedModel()));

  readonly effectiveModelId = computed<string>(() => this.ws.effectivePrimaryModel(this.selectedModel()));
  readonly effectiveModelUnavailable = computed<boolean>(() => this.ws.isModelUnavailable(this.effectiveModelId()));

  readonly effectiveThinkingValue = computed<string>(() => {
    const cur = (this.thinking() || '').trim();
    if (!cur) return '';
    return this.availableVariants().includes(cur) ? cur : '';
  });

  readonly normalizedStance = computed(() => {
    const raw = (this.stance() || 'discuss').trim().toLowerCase();
    return raw === 'ask' || !raw ? 'discuss' : raw;
  });

  readonly messages = computed<Record<string, unknown>[]>(() => {
    const ch = this.effectiveChat();
    return (ch?.['messages'] as Record<string, unknown>[] | undefined) ?? [];
  });

  readonly messageVizByIndex = computed<Array<{ events: ChatVizEvent[]; olderSlugs: Set<string> }>>(() => {
    const msgs = this.messages();
    const perMsg = msgs.map((m) => (m['role'] === 'assistant' ? this.extractMsgVizEvents(m) : []));
    const seenLater = new Set<string>();
    const result: Array<{ events: ChatVizEvent[]; olderSlugs: Set<string> }> = new Array(msgs.length);
    for (let i = msgs.length - 1; i >= 0; i--) {
      const evs = perMsg[i];
      const older = new Set<string>();
      for (const ev of evs) {
        if (ev.action !== 'proposed' && seenLater.has(ev.slug)) {
          older.add(ev.slug);
        }
      }
      for (const ev of evs) {
        if (ev.action !== 'proposed') {
          seenLater.add(ev.slug);
        }
      }
      result[i] = { events: evs, olderSlugs: older };
    }
    return result;
  });

  readonly slashModes = computed<SlashModeOption[]>(() => {
    const map = this.ws.stances();
    const keys = Object.keys(map);
    const base: SlashModeOption[] = !keys.length
      ? DEFAULT_SLASH_MODES
      : keys.map((k) => ({
          key: k === 'ask' ? 'discuss' : k,
          command: map[k]?.command || `/${k === 'ask' ? 'discuss' : k}`,
          label: map[k]?.label || k,
          hint: map[k]?.hint || '',
          kind: 'mode' as const,
        }));
    return [...base, VIZ_SLASH_OPT, COMPACT_SLASH_OPT];
  });

  readonly activeModeLabel = computed(() => {
    const cur = this.normalizedStance();
    const found = this.slashModes().find((m) => m.kind === 'mode' && m.key === cur);
    return found?.label ?? 'Discuss';
  });

  readonly slashQuery = computed<string | null>(() => {
    const txt = this.draft();
    if (!txt.startsWith('/')) return null;
    if (/\s/.test(txt)) return null;
    return txt.slice(1).toLowerCase();
  });

  readonly queuedMessages = computed<QueuedChatMessage[]>(() => {
    const cid = this.chatId();
    return cid ? (this.ws.chatQueues()[cid] ?? []) : [];
  });

  readonly queuePaused = computed<boolean>(() => {
    const cid = this.chatId();
    return cid ? Boolean(this.ws.chatQueuePaused()[cid]) : false;
  });

  readonly slashMenuVisible = computed(() => {
    if (!this.chat()) return false;
    return this.slashButtonOpen() || this.slashQuery() !== null;
  });

  readonly filteredSlashModes = computed<SlashModeOption[]>(() => {
    const q = this.slashQuery();
    const all = this.slashModes();
    if (!q) return all;
    return all.filter(
      (opt) =>
        opt.key.toLowerCase().includes(q) ||
        opt.command.slice(1).toLowerCase().includes(q) ||
        opt.label.toLowerCase().includes(q) ||
        opt.kind.toLowerCase().includes(q) ||
        (q.startsWith('critici') && opt.key === 'criticize'),
    );
  });

  readonly groupedSlashModes = computed<SlashOptionGroup[]>(() => groupSlashModes(this.filteredSlashModes()));

  readonly showLinkButton = computed(() => this.mode() === 'synth' || (this.isDocChat() && this.searchLibrary()));

  readonly visibleLinkedRefs = computed<string[]>(() => {
    if (this.showLinkButton()) return this.linkedRefs();
    if (this.isDocChat() || this.mode() === 'grading') return this.linkedRefs().filter((r) => /^viz:/i.test(r));
    return [];
  });

  readonly libraryRestricted = computed<boolean>(
    () => this.restrictPickerOpen() || this.libraryCollections().length > 0 || this.librarySources().length > 0,
  );

  readonly filteredLibSources = computed<ChatLibSourceOption[]>(() => {
    const q = this.libSourceQuery().trim().toLowerCase();
    const excl = this.excludeSourceId().trim();
    const list = this.libSourceOptions().filter((s) => !excl || s.id !== excl);
    if (!q) return list.slice(0, 40);
    return list
      .filter((s) => s.title.toLowerCase().includes(q) || s.slug.toLowerCase().includes(q) || s.id.toLowerCase().includes(q))
      .slice(0, 40);
  });

  readonly librarySummary = computed<string>(() => {
    if (!this.searchLibrary()) return '';
    const cols = this.libraryCollections();
    const srcs = this.librarySources();
    if (cols.length === 0 && srcs.length === 0) return 'Library: All';
    const parts: string[] = [];
    if (cols.length === 1) {
      const found = this.libCollectionOptions().find((c) => c.id === cols[0] || c.name === cols[0] || c.path === cols[0]);
      parts.push(found ? found.name : '1 col');
    } else if (cols.length > 1) {
      parts.push(`${cols.length} cols`);
    }
    if (srcs.length === 1) {
      const found = this.libSourceOptions().find((s) => s.id === srcs[0] || s.slug === srcs[0]);
      parts.push(found ? found.slug : '1 source');
    } else if (srcs.length > 1) {
      parts.push(`${srcs.length} sources`);
    }
    return `Library: ${parts.join(' · ')}`;
  });

  readonly activeOptionsCount = computed<number>(() => {
    if (this.mode() === 'grading') return 0;
    let count = 0;
    if (this.propose()) count += 1;
    if (this.mode() === 'reader' || this.mode() === 'manuscript') {
      if (this.fullSource()) count += 1;
      if (this.searchLibrary()) count += 1;
    }
    return count;
  });

  readonly hasSlowOption = computed<boolean>(
    () => (this.mode() === 'reader' || this.mode() === 'manuscript') && this.fullSource(),
  );

  readonly compactModelLabel = computed<string>(() => {
    const raw = this.effectiveModelId();
    const base = raw ? this.shortModel(raw) : 'Model';
    const th = this.effectiveThinkingValue();
    const lbl = th ? `${base} · ${this.formatVariant(th)}` : base;
    return this.effectiveModelUnavailable() ? `${lbl} (unavailable)` : lbl;
  });

  readonly workspaceSmallModel = this.ws.smallModel;

  readonly hasSecondaryOverride = computed<boolean>(
    () => this.isDocChat() && Boolean((this.smallModel() || '').trim()),
  );

  readonly modelTriggerTitle = computed<string>(() => {
    if (this.hasSecondaryOverride()) {
      return `Model & thinking · Secondary LLM override: ${shortModelName(this.smallModel())}`;
    }
    return 'Model & thinking';
  });

  readonly effectiveSmallModelId = computed<string>(() =>
    this.ws.effectiveSmallModel(this.smallModel(), this.selectedModel()),
  );

  readonly smallModelPlaceholder = computed<string>(() => {
    const wsSmall = this.workspaceSmallModel();
    return wsSmall ? `Default: Secondary (${shortModelName(wsSmall)})` : 'Default: Chat model';
  });

  readonly effectiveSmallModelUnavailable = computed<boolean>(() => {
    const explicit = (this.smallModel() || '').trim() || this.workspaceSmallModel();
    return Boolean(explicit) && this.ws.isModelUnavailable(explicit);
  });

  readonly secondaryBriefModelLabel = computed<string>(() => {
    const m = this.effectiveSmallModelId();
    return m ? shortModelName(m) : 'Secondary LLM';
  });

  readonly contextUsage = computed<{
    tokens: number;
    limit: number | null;
    pct: number | null;
    input: number;
    output: number;
    cacheRead: number;
    estimated: boolean;
    rotated: boolean;
    carriedMessages: number;
    totalMessages: number;
    hasBrief: boolean;
    compactedAt: string;
    level: 'ok' | 'warn' | 'danger';
    label: string;
    title: string;
  } | null>(() => {
    const ch = this.effectiveChat();
    if (!ch) return null;
    const liveU = this.liveStream()?.usage ?? null;
    const useLive = Boolean(liveU && liveU.tokens > 0);
    const saved = (ch['context_usage'] as Record<string, unknown> | null | undefined) ?? null;
    const savedTokens = Number(saved?.['tokens'] ?? 0);
    let tokens = 0;
    let estimated = false;
    if (useLive && liveU) {
      tokens = liveU.tokens;
      estimated = Boolean(liveU.estimated);
    } else if (Number.isFinite(savedTokens) && savedTokens > 0) {
      tokens = savedTokens;
      estimated = Boolean(saved?.['estimated']);
    } else if (!saved?.['compacted']) {
      // Fallback estimate for legacy chats that have messages predating persisted context_usage
      let msgChars = 0;
      for (const m of this.messages()) {
        if (m['role'] === 'user' || m['role'] === 'assistant') {
          msgChars += String(m['content'] ?? '').length;
        }
      }
      if (msgChars > 0) {
        tokens = Math.max(1, Math.round(msgChars / 4));
        estimated = true;
      }
    }
    const savedLim = Number(saved?.['limit'] ?? 0);
    const savedModel = String(saved?.['model'] ?? '').trim();
    const effModel = this.effectiveModelId();
    const modelLim = this.ws.modelContextLimit(effModel);
    const canUseSavedLim = this.ws.models().length === 0 || !savedModel || savedModel === effModel;
    const limit = modelLim ?? (canUseSavedLim && Number.isFinite(savedLim) && savedLim > 0 ? Math.round(savedLim) : null);
    const pct = limit ? Math.round((tokens / limit) * 100) : null;
    const level: 'ok' | 'warn' | 'danger' = pct !== null && pct >= 90 ? 'danger' : pct !== null && pct >= 75 ? 'warn' : 'ok';
    const prefix = estimated && tokens > 0 ? '~' : '';
    const tokText = tokens > 0 ? this.formatTokens(tokens) : '0';
    const label = limit ? `${prefix}${tokText} / ${this.formatTokens(limit)}` : `${prefix}${tokText} tok`;
    const title = limit
      ? `Context size: ${prefix}${Math.round(tokens).toLocaleString()} / ${limit.toLocaleString()} tokens (${pct}%)`
      : `Context size: ${prefix}${Math.round(tokens).toLocaleString()} tokens`;
    return {
      tokens: Math.round(tokens),
      limit,
      pct,
      input: useLive && liveU ? Number(liveU.input ?? 0) : Number(saved?.['input'] ?? 0),
      output: useLive && liveU ? Number(liveU.output ?? 0) : Number(saved?.['output'] ?? 0),
      cacheRead: useLive && liveU ? Number(liveU.cache_read ?? 0) : Number(saved?.['cache_read'] ?? 0),
      estimated,
      rotated: Boolean(saved?.['rotated']),
      carriedMessages: Number(saved?.['carried_messages'] ?? 0) || 0,
      totalMessages: Number(saved?.['total_messages'] ?? 0) || 0,
      hasBrief: Boolean(saved?.['has_brief']),
      compactedAt: String(saved?.['compacted_at'] ?? ''),
      level,
      label,
      title,
    };
  });

  readonly composerPlaceholder = computed(() => {
    if (this.isRunning()) {
      return 'Type a follow-up to enqueue… (Enter to queue, Shift+Enter for newline)';
    }
    const cur = this.normalizedStance();
    if (cur !== 'discuss') {
      return `${this.activeModeLabel()} mode… (Enter to send, /discuss to reset)`;
    }
    if (this.mode() === 'grading') {
      return 'Discuss across your manuscripts, research sources, and notes… (type / for modes, /viz subagent & commands, Enter to send)';
    }
    if (this.mode() === 'manuscript') {
      return 'Ask about this manuscript, attached interviews, or citations… (type / for modes, /viz subagent & commands, Enter to send)';
    }
    return this.mode() === 'reader'
      ? 'Discuss this source… (type / for modes, /viz subagent & commands, Enter to send)'
      : 'Discuss across your sources… (type / for modes, /viz subagent & commands, Enter to send)';
  });

  constructor() {
    effect(() => {
      const cid = this.chatId();
      if (cid !== this.lastChatId) {
        const prevCid = this.lastChatId;
        this.lastChatId = cid;
        this.stickToBottom = true;
        this.syncedOverrideFromBase = null;
        this.syncedChatOverride.set(null);
        this.undoingMessageIndex.set(null);
        this.stopReconcilePoll();
        untracked(() => {
          const prevPending = prevCid ? this.getPendingSend(prevCid) : null;
          const promotingDraft = Boolean(
            prevCid &&
            cid &&
            isDraftChatId(prevCid) &&
            !isDraftChatId(cid) &&
            prevPending &&
            this.sending() &&
            this.messages().length <= 1,
          );
          const rollingBackDraft = Boolean(
            prevCid &&
            cid &&
            !isDraftChatId(prevCid) &&
            isDraftChatId(cid) &&
            prevPending &&
            prevPending.originDraftId === cid,
          );
          if (promotingDraft || rollingBackDraft) {
            if (prevPending) {
              this.setPendingSend(prevCid, null);
              this.setPendingSend(cid, {
                ...prevPending,
                chatId: cid,
                originDraftId: promotingDraft ? prevCid : undefined,
                sawRunning: prevPending.sawRunning || this.sending(),
              });
            }
            const wasPrevSending = this.prevSendingByChat.get(prevCid);
            if (wasPrevSending !== undefined) {
              this.prevSendingByChat.delete(prevCid);
              this.prevSendingByChat.set(cid, wasPrevSending);
            }
            const prevQueued = this.ws.queuedChatMessages(prevCid);
            const wasPaused = Boolean(this.ws.chatQueuePaused()[prevCid]);
            if (prevQueued.length > 0) {
              for (const qm of prevQueued) {
                this.ws.enqueueChatMessage(cid, {
                  rawDraft: qm.rawDraft,
                  content: qm.content,
                  stance: qm.stance,
                  selection: qm.selection,
                });
              }
              this.ws.clearChatQueue(prevCid);
              if (wasPaused) {
                this.ws.setChatQueuePaused(cid, true);
              }
            }
            const curDraft = this.draft();
            if (curDraft) {
              this.ws.setChatDraft(prevCid, '');
              this.ws.setChatDraft(cid, curDraft);
            } else {
              this.draft.set(this.ws.getChatDraft(cid));
            }
            return;
          }
          this.optionsMenuOpen.set(false);
          this.modelMenuOpen.set(false);
          this.contextMenuOpen.set(false);
          this.pageContextMenuOpen.set(false);
          this.annPickerOpen.set(false);
          this.pageRangeDraft.set('');
          this.linkMenuOpen.set(false);
          this.slashButtonOpen.set(false);
          this.restrictPickerOpen.set(false);
          this.draft.set(this.ws.getChatDraft(cid));
        });
      }
    });

    effect(() => {
      const base = this.chat();
      const ov = untracked(() => this.syncedChatOverride());
      if (ov && this.hasChatCaughtUp(base, ov)) {
        this.syncedOverrideFromBase = null;
        this.syncedChatOverride.set(null);
      }
    });

    let firstRev = true;
    effect(() => {
      this.events.revision();
      if (firstRev) {
        firstRev = false;
        return;
      }
      this.libOptionsLoaded = false;
      this.libOptionsFailed = false;
      if (
        this.optionsMenuOpen() &&
        (this.mode() === 'reader' || this.mode() === 'manuscript') &&
        this.searchLibrary()
      ) {
        void this.loadLibraryScopeOptions();
      }
    });

    effect(() => {
      const m = this.mode();
      const sl = this.searchLibrary();
      const cols = this.libraryCollections();
      const srcs = this.librarySources();
      if (
        (m === 'reader' || m === 'manuscript') &&
        sl &&
        (cols.length > 0 || srcs.length > 0) &&
        !this.libOptionsLoaded &&
        !this.libOptionsInFlight &&
        !this.libOptionsFailed
      ) {
        void this.loadLibraryScopeOptions();
      }
    });

    effect(() => {
      const isSendingNow = this.sending();
      const msgs = this.messages();
      const cid = this.chatId();
      const recordedErr = cid ? (this.ws.chatErrors()[cid] ?? '') : '';
      const pending = this.currentPendingSend();
      untracked(() => {
        const prevSending = cid ? (this.prevSendingByChat.get(cid) ?? false) : false;
        if (pending && pending.chatId === cid) {
          if (isSendingNow) {
            pending.sawRunning = true;
          }
          const lastMsg = msgs.length > 0 ? msgs[msgs.length - 1] : null;
          const gotReply = msgs.length > pending.prevCount && lastMsg !== null && String(lastMsg['role'] ?? '') !== 'user';
          if (gotReply) {
            this.ws.setChatError(cid, '');
            this.ws.clearChatStream(cid);
            this.setPendingSend(cid, null);
          } else if (!isSendingNow && ((prevSending && pending.sawRunning) || Boolean(recordedErr))) {
            if (pending.stopped) {
              this.ws.clearChatStream(cid);
              this.setPendingSend(cid, null);
            } else {
              // Turn ended without a reply — preserve failed message without overwriting anything user is typing
              let preservedInQueue = false;
              if (!this.draft().trim()) {
                this.draft.set(pending.rawDraft);
                this.ws.setChatDraft(cid, pending.rawDraft);
              } else {
                this.ws.unshiftQueuedChatMessage(cid, {
                  rawDraft: pending.rawDraft,
                  content: pending.content,
                  stance: pending.stance,
                  selection: pending.selection,
                });
                preservedInQueue = true;
              }
              if (this.ws.queuedChatMessages(cid).length > 0) {
                this.ws.setChatQueuePaused(cid, true);
              }
              const streamErr = this.ws.activeChatStream(cid)?.error || '';
              const latestToastErr = [...this.toast.toasts()].reverse().find((t) => t.kind === 'error')?.message ?? '';
              const offlineErr = !this.ws.online()
                ? (this.ws.agentError() || 'Agent server is offline. Start it with bin/litkit-sbx serve and try again.')
                : '';
              const fallback = preservedInQueue
                ? 'Message could not be sent — moved back to the front of your paused queue.'
                : 'Message could not be sent. Your draft was preserved — try again.';
              this.ws.setChatError(cid, recordedErr || streamErr || latestToastErr || offlineErr || fallback);
              this.ws.clearChatStream(cid);
              this.setPendingSend(cid, null);
              void this.ws.refreshAgent();
            }
          }
        }
        if (cid) {
          this.prevSendingByChat.set(cid, isSendingNow);
        }
      });
    });

    effect(() => {
      const cid = this.chatId();
      const running = this.isRunning();
      const queued = this.queuedMessages();
      const paused = this.queuePaused();
      const pending = this.currentPendingSend();
      untracked(() => {
        if (!cid || running || paused || queued.length === 0 || pending || this.drainScheduledFor === cid) {
          return;
        }
        this.drainScheduledFor = cid;
        queueMicrotask(() => {
          if (this.drainScheduledFor === cid) this.drainScheduledFor = '';
          if (this.chatId() !== cid || this.isRunning() || this.queuePaused() || this.getPendingSend(cid)) return;
          const next = this.ws.shiftQueuedChatMessage(cid);
          if (!next) return;
          this.dispatchTurn(cid, next.rawDraft, next.content, next.stance, next.selection);
        });
      });
    });

    const destroyRef = inject(DestroyRef);
    const completed$ = (this.ws as { completedChats$?: { subscribe: (fn: (ev: { chatId: string; seq: number }) => void) => { unsubscribe(): void } } }).completedChats$;
    if (completed$ && typeof completed$.subscribe === 'function') {
      const sub = completed$.subscribe((done) => {
        const cid = untracked(() => this.chatId());
        if (!done || !cid || done.chatId !== cid) return;
        this.stopReconcilePoll();
        if (!untracked(() => this.sending())) {
          void this.reconcileChatFromServer(cid);
        }
      });
      destroyRef.onDestroy(() => sub.unsubscribe());
    } else {
      effect(() => {
        const done = this.ws.lastCompletedChat();
        const cid = this.chatId();
        if (!done || !cid || done.chatId !== cid) return;
        untracked(() => {
          this.stopReconcilePoll();
          if (!this.sending()) {
            void this.reconcileChatFromServer(cid);
          }
        });
      });
    }

    effect(() => {
      const ch = this.effectiveChat();
      const cid = String(ch?.['id'] ?? '');
      const serverRunning = Boolean(ch?.['running']) || (cid ? this.ws.activeChatIds().includes(cid) : false);
      const localSending = this.sending();
      untracked(() => {
        if (cid && serverRunning && !localSending) {
          this.scheduleReconcilePoll(cid);
        } else {
          this.stopReconcilePoll();
        }
      });
    });

    effect(() => {
      const cur = (this.thinking() || '').trim();
      if (!cur) return;
      const sel = (this.selectedModel() || '').trim();
      if (!sel && !this.ws.settingsLoaded()) return;
      const effModelId = this.ws.effectivePrimaryModel(sel);
      if (!effModelId) return;
      const matched = this.ws.models().find((m) => m.id === effModelId);
      if (!matched) return;
      const variants = matched.variants ?? [];
      if (!variants.includes(cur)) {
        this.thinkingChange.emit('');
      }
    });

    effect(() => {
      const list = this.filteredSlashModes();
      if (this.slashIndex() >= list.length) {
        this.slashIndex.set(0);
      }
    });

    effect(() => {
      this.messages();
      this.streamText();
      this.streamTools();
      this.isRunning();
      if (!this.stickToBottom) return;
      queueMicrotask(() => {
        const el = this.scrollBox()?.nativeElement;
        if (el && this.stickToBottom) el.scrollTop = el.scrollHeight;
      });
    });
  }

  ngOnDestroy(): void {
    if (this.linkTimer) {
      clearTimeout(this.linkTimer);
      this.linkTimer = null;
    }
    this.stopReconcilePoll();
  }

  private reconcileBackoffMs = 3000;

  private stopReconcilePoll(): void {
    this.reconcileBackoffMs = 3000;
    if (this.reconcilePollTimer) {
      clearTimeout(this.reconcilePollTimer);
      this.reconcilePollTimer = null;
    }
  }

  private scheduleReconcilePoll(chatId: string, delayMs = 3000): void {
    if (this.reconcilePollTimer) {
      clearTimeout(this.reconcilePollTimer);
      this.reconcilePollTimer = null;
    }
    this.reconcilePollTimer = setTimeout(() => {
      this.reconcilePollTimer = null;
      if (this.chatId() !== chatId || this.sending()) return;
      void this.reconcileChatFromServer(chatId);
    }, delayMs);
  }

  private async reconcileChatFromServer(chatId: string): Promise<void> {
    if (!chatId || isDraftChatId(chatId)) return;
    const seq = ++this.reconcileSeq;
    const rescheduleOnError = () => {
      if (seq === this.reconcileSeq && this.chatId() === chatId && !this.sending()) {
        const delay = this.reconcileBackoffMs;
        this.reconcileBackoffMs = Math.min(15_000, this.reconcileBackoffMs * 2);
        this.scheduleReconcilePoll(chatId, delay);
      }
    };
    try {
      const ch = this.chat();
      const query: { kind?: string; source_id?: string } = {};
      if (ch?.['kind']) query.kind = String(ch['kind']);
      if (ch?.['source_id']) query.source_id = String(ch['source_id']);
      const res = await this.api.client.GET('/api/chats', { params: { query } });
      if (seq !== this.reconcileSeq || this.chatId() !== chatId) return;
      if (res.error || !res.data) {
        rescheduleOnError();
        return;
      }
      this.reconcileBackoffMs = 3000;
      if (this.sending()) {
        this.stopReconcilePoll();
        return;
      }
      const found = (res.data as Record<string, unknown>[]).find((c) => String(c['id'] ?? '') === chatId);
      if (!found) return;
      if (!this.hasChatCaughtUp(this.chat(), found)) {
        this.syncedOverrideFromBase = null;
        this.syncedChatOverride.set(found);
        this.chatUpdated.emit(found);
        if (this.hasChatCaughtUp(this.chat(), found)) {
          this.syncedOverrideFromBase = null;
          this.syncedChatOverride.set(null);
        }
      }
      if (Boolean(found['running']) && !this.sending()) {
        this.scheduleReconcilePoll(chatId);
      } else {
        this.stopReconcilePoll();
      }
    } catch {
      rescheduleOnError();
    }
  }

  dismissSendError(): void {
    const cid = this.chatId();
    if (cid) this.ws.setChatError(cid, '');
  }

  async onStop(): Promise<void> {
    const cid = this.chatId();
    const curPending = this.getPendingSend(cid);
    if (curPending && curPending.chatId === cid) {
      curPending.stopped = true;
    }
    if (cid && this.ws.queuedChatMessages(cid).length > 0) {
      this.ws.setChatQueuePaused(cid, true);
    }
    this.stop.emit();
    if (cid && !isDraftChatId(cid) && !this.sending()) {
      try {
        await this.api.client.POST('/api/chats/{chat_id}/stop', { params: { path: { chat_id: cid } } });
      } catch {
        // Ignore stop errors
      }
      this.ws.clearChatStream(cid);
      void this.reconcileChatFromServer(cid);
    }
  }

  onModelSelected(model: string): void {
    this.modelChange.emit(model);
  }

  onSmallModelSelected(model: string): void {
    this.smallModelChange.emit(model);
  }

  onTogglePropose(enabled: boolean): void {
    this.proposeChange.emit(enabled);
    if (this.messages().length > 0) {
      const lbl = this.mode() === 'manuscript' ? 'AI annotations & review notes' : 'Proposals';
      this.toast.show(
        enabled ? `${lbl} enabled for next turn` : `${lbl} disabled — read-only mode`,
        'info',
      );
    }
  }

  async undoChatSession(msgOrSessionId: Record<string, unknown> | string, msgIndex?: number): Promise<void> {
    if (this.isRunning() || this.undoingMessageIndex() !== null) return;
    const isObj = typeof msgOrSessionId === 'object' && msgOrSessionId !== null;
    const sid = (isObj ? String(msgOrSessionId['session_id'] ?? '') : String(msgOrSessionId ?? '')).trim();
    const cid = this.chatId();
    const idx =
      typeof msgIndex === 'number' && Number.isInteger(msgIndex) && msgIndex >= 0
        ? msgIndex
        : isObj
          ? this.messages().indexOf(msgOrSessionId)
          : -1;
    if (cid && !isDraftChatId(cid) && idx >= 0) {
      const body: { expected_ts?: string; expected_session_id?: string } = {};
      if (isObj) {
        const msgTs = String(msgOrSessionId['ts'] ?? msgOrSessionId['at'] ?? '');
        if (msgTs) body.expected_ts = msgTs;
        if (sid) body.expected_session_id = sid;
      }
      this.undoingMessageIndex.set(idx);
      try {
        const res = await this.api.client.POST('/api/chats/{chat_id}/messages/{message_index}/undo', {
          params: { path: { chat_id: cid, message_index: idx } },
          body,
        });
        if (res.error) {
          this.toast.show(extractError(res.error, 'Undo conflict'), 'error');
          return;
        }
        const data = (res.data ?? {}) as Record<string, unknown>;
        const updated = data['chat'] as Record<string, unknown> | undefined;
        if (isObj && this.mapped() === msgOrSessionId) {
          this.mapped.set(null);
        }
        const pending = this.getPendingSend(cid);
        if (pending) {
          const removed = (data['deleted_message'] ? 1 : 0) + (data['deleted_user_message'] ? 1 : 0);
          pending.prevCount = Math.max(0, pending.prevCount - removed);
        }
        if (updated && String(updated['id'] ?? '') === cid) {
          if (this.chatId() === cid) {
            this.syncedOverrideFromBase = this.chat();
            this.syncedChatOverride.set(updated);
          }
          this.chatUpdated.emit(updated);
          if (this.hasChatCaughtUp(this.chat(), updated)) {
            this.syncedOverrideFromBase = null;
            this.syncedChatOverride.set(null);
          }
        }
        const undone = (data['undone_revisions'] as unknown[] | undefined)?.length ?? 0;
        const deletedTurn = Boolean(data['deleted_user_message']);
        this.toast.show(
          undone
            ? 'Chat changes undone'
            : deletedTurn
              ? 'Messages removed (no recorded changes to undo)'
              : 'Message removed (no recorded changes to undo)',
          'success',
        );
        await this.ws.refresh();
      } catch {
        this.toast.show('Undo failed', 'error');
      } finally {
        this.undoingMessageIndex.set(null);
      }
      return;
    }
    if (!sid) return;
    const revAfter = isObj && typeof msgOrSessionId['rev_after'] === 'number' ? msgOrSessionId['rev_after'] : undefined;
    const revMax = isObj && typeof msgOrSessionId['rev_max'] === 'number' ? msgOrSessionId['rev_max'] : undefined;
    const body: { session_ids: string[]; after_rev_id?: number; max_rev_id?: number } = { session_ids: [sid] };
    if (revAfter !== undefined && revMax !== undefined) {
      body.after_rev_id = revAfter;
      body.max_rev_id = revMax;
    }
    try {
      const res = await this.api.client.POST('/api/undo', { body });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Undo conflict'), 'error');
        return;
      }
      const undone = (res.data?.['undone_revisions'] as unknown[] | undefined)?.length ?? 0;
      this.toast.show(undone ? 'Chat changes undone' : 'Nothing to undo', 'success');
      await this.ws.refresh();
    } catch {
      this.toast.show('Undo failed', 'error');
    }
  }

  onMessagesScroll(): void {
    const el = this.scrollBox()?.nativeElement;
    if (!el) return;
    this.stickToBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  }

  @HostListener('document:click')
  onDocClick(): void {
    if (this.openMenu() !== null) this.openMenu.set(null);
  }

  @HostListener('document:keydown.escape', ['$event'])
  onDocEscape(ev: Event): void {
    if (this.openMenu() !== null) {
      this.openMenu.set(null);
      ev.stopPropagation();
    }
  }

  private toggleMenu(key: Exclude<ChatMenu, null>, ev?: Event): boolean {
    ev?.stopPropagation();
    const opening = this.openMenu() !== key;
    this.openMenu.set(opening ? key : null);
    return opening;
  }

  toggleOptionsMenu(ev: Event): void {
    if (
      this.toggleMenu('options', ev) &&
      (this.mode() === 'reader' || this.mode() === 'manuscript') &&
      this.searchLibrary() &&
      !this.libOptionsLoaded
    ) {
      this.libOptionsFailed = false;
      void this.loadLibraryScopeOptions();
    }
  }

  toggleModelMenu(ev: Event): void {
    this.toggleMenu('model', ev);
  }

  toggleContextMenu(ev: Event): void {
    this.toggleMenu('context', ev);
  }

  togglePageContextMenu(ev: Event): void {
    this.toggleMenu('pageContext', ev);
  }

  formatPageChip(pg: number): string {
    const labels = this.pageLabels();
    if (labels.length > 0) {
      return formatPageRef({ pages: this.totalPages(), page_labels: labels }, pg);
    }
    return `p. ${pg}`;
  }

  formatAnnotationLoc(ann: Record<string, unknown>): string {
    const pg = Number(ann['page'] ?? 0);
    if (Number.isInteger(pg) && pg >= 1) return this.formatPageChip(pg);
    const sec = String(ann['section'] ?? '').trim();
    return sec || 'Annotation';
  }

  toggleIncludeCurrentPage(): void {
    this.includeCurrentPageChange.emit(!this.includeCurrentPage());
  }

  pinCurrentPage(): void {
    const pg = this.currentPage();
    if (!pg || pg < 1) return;
    const cur = this.sortedContextPages();
    if (cur.includes(pg)) return;
    if (cur.length >= 12) {
      this.toast.show('Up to 12 whole pages can be pinned at once — remove one first.', 'info');
      return;
    }
    const next = [...cur, pg].sort((a, b) => a - b);
    this.contextPagesChange.emit(next);
  }

  addPagesFromDraft(): void {
    const raw = this.pageRangeDraft().trim();
    if (!raw) return;
    const parsed = parsePageSelectionInput(raw, this.totalPages(), this.pageLabels());
    if (parsed.length === 0) {
      this.toast.show(`Enter page numbers between 1 and ${this.totalPages()} (e.g. 2, 5-7)`, 'info');
      return;
    }
    const combined = Array.from(new Set([...this.sortedContextPages(), ...parsed])).sort((a, b) => a - b);
    if (combined.length > 12) {
      this.toast.show('Capped at 12 pinned pages in chat context.', 'info');
    }
    this.contextPagesChange.emit(combined.slice(0, 12));
    this.pageRangeDraft.set('');
  }

  addAllPages(): void {
    const total = Math.min(12, Math.max(0, Math.floor(this.totalPages())));
    if (total <= 0) return;
    this.contextPagesChange.emit(Array.from({ length: total }, (_, i) => i + 1));
  }

  removeContextPage(pg: number): void {
    this.removeContextPages([pg]);
  }

  removeContextPages(pages: readonly number[]): void {
    const drop = new Set(pages);
    this.contextPagesChange.emit(this.sortedContextPages().filter((p) => !drop.has(p)));
  }

  clearContextPages(): void {
    this.contextPagesChange.emit([]);
  }

  onToggleIncludeAnnotations(enabled: boolean): void {
    this.includeAnnotationsChange.emit(enabled);
    if (!enabled) {
      this.annPickerOpen.set(false);
    }
  }

  selectAllAnnotations(): void {
    this.annPickerOpen.set(false);
    if (this.selectedAnnotationIds() !== null) {
      this.selectedAnnotationIdsChange.emit(null);
    }
  }

  enableSpecificAnnotations(): void {
    this.annPickerOpen.set(true);
    if (this.selectedAnnotationIds() === null) {
      const allIds = this.annotations()
        .map((a) => String(a['id'] ?? ''))
        .filter(Boolean);
      this.selectedAnnotationIdsChange.emit(allIds);
    }
  }

  isAnnotationSelected(annId: string): boolean {
    const sel = this.selectedAnnotationIds();
    if (sel === null) return true;
    return sel.includes(annId);
  }

  toggleAnnotationId(annId: string): void {
    const cur =
      this.selectedAnnotationIds() ??
      this.annotations()
        .map((a) => String(a['id'] ?? ''))
        .filter(Boolean);
    const next = cur.includes(annId) ? cur.filter((id) => id !== annId) : [...cur, annId];
    this.selectedAnnotationIdsChange.emit(next);
  }

  async compactChat(): Promise<void> {
    const cid = this.chatId();
    if (!cid || isDraftChatId(cid) || this.compactingChatIds().has(cid)) return;
    if (!this.hasSessionHistory()) {
      this.toast.show('Send at least one message before compacting this chat.', 'info');
      return;
    }
    if (this.isRunning()) {
      this.toast.show('Wait for the current turn to finish before compacting.', 'info');
      return;
    }
    this.contextMenuOpen.set(false);
    this.slashButtonOpen.set(false);
    this.compactingChatIds.update((set) => {
      const next = new Set(set);
      next.add(cid);
      return next;
    });
    this.ws.setChatError(cid, '');
    try {
      const res = await this.api.client.POST('/api/chats/{chat_id}/compact', {
        params: { path: { chat_id: cid } },
      });
      if (res.error || !res.data) {
        const msg = extractError(res.error, 'Could not compact chat history');
        this.ws.setChatError(cid, msg);
        this.toast.show(msg, 'error');
        return;
      }
      const updated = res.data as Record<string, unknown>;
      if (this.chatId() === cid) {
        this.syncedOverrideFromBase = this.chat();
        this.syncedChatOverride.set(updated);
      }
      this.chatUpdated.emit(updated);
      if (this.hasChatCaughtUp(this.chat(), updated)) {
        this.syncedOverrideFromBase = null;
        this.syncedChatOverride.set(null);
      }
      this.toast.show('Chat history compacted', 'success');
    } catch {
      const msg = 'Could not compact chat history — network error';
      this.ws.setChatError(cid, msg);
      this.toast.show(msg, 'error');
    } finally {
      this.compactingChatIds.update((set) => {
        if (!set.has(cid)) return set;
        const next = new Set(set);
        next.delete(cid);
        return next;
      });
      this.ws.clearChatStream(cid);
    }
  }

  onToggleSearchLibrary(enabled: boolean): void {
    this.searchLibraryChange.emit(enabled);
    if (!enabled) {
      this.restrictPickerOpen.set(false);
      if (this.linkMenuOpen()) this.linkMenuOpen.set(false);
    } else if (!this.libOptionsLoaded) {
      this.libOptionsFailed = false;
      void this.loadLibraryScopeOptions();
    }
  }

  setLibraryAll(): void {
    this.restrictPickerOpen.set(false);
    if (this.libraryCollections().length > 0 || this.librarySources().length > 0) {
      this.libraryScopeChange.emit({ collections: [], sources: [] });
    }
  }

  enableLibraryRestrict(): void {
    this.restrictPickerOpen.set(true);
    if (!this.libOptionsLoaded) {
      this.libOptionsFailed = false;
      void this.loadLibraryScopeOptions();
    }
  }

  toggleLibraryCollection(colId: string): void {
    const cur = this.libraryCollections();
    const next = cur.includes(colId) ? cur.filter((x) => x !== colId) : [...cur, colId];
    this.libraryScopeChange.emit({ collections: next, sources: this.librarySources() });
  }

  toggleLibrarySource(srcId: string): void {
    const cur = this.librarySources();
    const next = cur.includes(srcId) ? cur.filter((x) => x !== srcId) : [...cur, srcId];
    this.libraryScopeChange.emit({ collections: this.libraryCollections(), sources: next });
  }

  private async loadLibraryScopeOptions(): Promise<void> {
    if (this.libOptionsInFlight) return;
    this.libOptionsInFlight = true;
    this.libOptionsFailed = false;
    this.libScopeLoading.set(true);
    try {
      const [cRes, sRes] = await Promise.all([
        this.api.client.GET('/api/collections'),
        this.api.client.GET('/api/sources', { params: { query: { include_manuscripts: false } } }),
      ]);
      if (cRes.error || sRes.error) {
        this.libOptionsFailed = true;
        return;
      }
      const cols = ((cRes.data as Record<string, unknown>[] | undefined) ?? []).map((c) => ({
        id: String(c['id'] ?? ''),
        name: String(c['name'] ?? ''),
        path: String(c['path'] ?? c['name'] ?? ''),
        totalCount: Number(c['total_count'] ?? c['source_count'] ?? 0),
      })).filter((c) => Boolean(c.id));
      const srcs = ((sRes.data as Record<string, unknown>[] | undefined) ?? [])
        .filter((s) => String(s['kind'] ?? '') !== 'manuscript')
        .map((s) => ({
          id: String(s['id'] ?? ''),
          slug: String(s['slug'] ?? ''),
          title: String(s['title'] ?? s['slug'] ?? ''),
        }))
        .filter((s) => Boolean(s.id));
      this.libCollectionOptions.set(cols);
      this.libSourceOptions.set(srcs);
      this.libOptionsLoaded = true;
    } catch {
      this.libOptionsFailed = true;
    } finally {
      this.libOptionsInFlight = false;
      this.libScopeLoading.set(false);
    }
  }

  onThinkingChange(ev: Event): void {
    const el = ev.target as HTMLSelectElement;
    this.thinkingChange.emit(el.value);
  }

  formatVariant(v: string): string {
    return v ? capitalize(v) : 'Auto';
  }

  linkedLabel(ref: string): string {
    return this.labelCache()[ref] || ref;
  }

  toggleLinkMenu(ev: Event): void {
    if (this.toggleMenu('link', ev)) {
      void this.loadLinkSuggestions();
    }
  }

  onLinkQueryChange(val: string): void {
    this.linkQuery.set(val);
    if (this.linkTimer) clearTimeout(this.linkTimer);
    this.linkTimer = setTimeout(() => void this.loadLinkSuggestions(), 120);
  }

  setLinkKindFilter(kind: string): void {
    this.linkKindFilter.set(kind);
    void this.loadLinkSuggestions();
  }

  private async loadLinkSuggestions(): Promise<void> {
    const seq = ++this.linkReqSeq;
    this.linkLoading.set(true);
    try {
      const res = await fetchReferenceSuggestions(this.api, {
        q: this.linkQuery().trim(),
        kind: this.linkKindFilter() || undefined,
        limit: 25,
      });
      if (seq !== this.linkReqSeq) return;
      if (res) {
        this.linkSuggestions.set(res.items);
        this.labelCache.update((m) => {
          const next = { ...m };
          for (const it of res.items) {
            next[it.target] = `${it.badge}: ${it.label}`;
          }
          return next;
        });
      }
    } catch {
      if (seq === this.linkReqSeq) this.linkSuggestions.set([]);
    } finally {
      if (seq === this.linkReqSeq) this.linkLoading.set(false);
    }
  }

  toggleLinkedRef(item: ReferenceSuggestion): void {
    this.labelCache.update((m) => ({ ...m, [item.target]: `${item.badge}: ${item.label}` }));
    const cur = this.linkedRefs();
    const next = cur.includes(item.target) ? cur.filter((x) => x !== item.target) : [...cur, item.target];
    this.linkedRefsChange.emit(next);
  }

  removeLinkedRef(ref: string): void {
    this.linkedRefsChange.emit(this.linkedRefs().filter((x) => x !== ref));
  }

  /** Allow parent components (e.g. Synth prefill) to set draft text. */
  setDraft(text: string): void {
    this.draft.set(text);
    this.ws.setChatDraft(this.chatId(), text);
  }

  readonly isPermissionToolError = isPermissionToolError;
  readonly isSubagentTool = isSubagentTool;
  readonly toolDetailTitle = toolDetailTitle;
  readonly isVizCommandText = isVizCommandText;
  readonly stripVizCommandText = stripVizCommandText;

  contextSourceLabel(cu: { tokens: number; estimated: boolean; compactedAt: string }): string {
    if (cu.tokens === 0) {
      return !cu.compactedAt && this.messages().length === 0 ? 'Empty chat' : 'Awaiting next turn';
    }
    return cu.estimated ? 'Estimated (~chars/4)' : 'Provider token count';
  }

  msgTools(m: Record<string, unknown>): Record<string, unknown>[] {
    return (m['tools'] as Record<string, unknown>[] | undefined) ?? [];
  }

  msgPermissionErrorCount(m: Record<string, unknown>): number {
    return this.msgTools(m).filter((t) => isPermissionToolError(t)).length;
  }

  msgFailedToolCount(m: Record<string, unknown>): number {
    return this.msgTools(m).filter((t) => String(t['status'] ?? '') === 'error').length;
  }

  private extractMsgVizEvents(m: Record<string, unknown>): ChatVizEvent[] {
    return extractMsgVizEvents(m);
  }

  onOpenChatViz(slug: string): void {
    if (this.mode() === 'synth') {
      this.openViz.emit(slug);
    } else {
      this.citeModal.openViz(slug);
    }
  }

  onLinkVizToChat(ref: string): void {
    const cur = this.linkedRefs();
    if (!cur.includes(ref)) {
      this.linkedRefsChange.emit([...cur, ref]);
      this.toast.show(`Linked ${ref} — ask how to update or expand it`, 'info');
    } else {
      this.toast.show(`${ref} is already linked to this chat`, 'info');
    }
    queueMicrotask(() => this.draftInput()?.nativeElement.focus());
  }

  msgBriefFailure(m: Record<string, unknown>): string {
    const found = this.msgTools(m).find((t) => String(t['tool'] ?? '') === 'small-reader' && String(t['status'] ?? '') === 'error');
    if (!found) return '';
    return String(found['title'] || found['error'] || 'Full-source brief failed');
  }

  msgRotationNotice(m: Record<string, unknown>): string {
    return formatMsgRotationNotice(m);
  }

  readonly formatTokens = formatTokens;
  readonly shortModel = shortModelName;

  onDraftInput(val: string): void {
    this.draft.set(val);
    this.ws.setChatDraft(this.chatId(), val);
    if (val.startsWith('/')) {
      this.slashIndex.set(0);
    } else if (this.slashButtonOpen()) {
      this.openMenu.set(null);
    }
  }

  toggleSlashMenu(ev?: Event): void {
    if (this.toggleMenu('slash', ev)) {
      queueMicrotask(() => this.draftInput()?.nativeElement.focus());
    }
    this.slashIndex.set(0);
  }

  pickSlashMode(opt: SlashModeOption): void {
    const typedSlash = this.slashQuery() !== null;
    this.slashButtonOpen.set(false);
    if (opt.isAction && opt.key === 'compact') {
      if (typedSlash) this.setDraft('');
      void this.compactChat();
      return;
    }
    if (opt.key === 'viz') {
      const cur = this.draft().trim();
      const next = typedSlash || !cur ? '/viz ' : `/viz ${cur}`;
      this.setDraft(next);
      queueMicrotask(() => this.draftInput()?.nativeElement.focus());
      return;
    }
    if (typedSlash) {
      // User typed /... -> insert command prefix for either one-shot prompt or immediate Enter to switch mode
      this.setDraft(`${opt.command} `);
    } else {
      // User clicked toolbar mode menu -> switch sticky mode immediately
      this.stanceChange.emit(opt.key);
      this.toast.show(opt.key === 'discuss' ? 'Discuss mode' : `${opt.label} mode active`, 'info');
    }
    queueMicrotask(() => this.draftInput()?.nativeElement.focus());
  }

  private parseLeadingSlash(raw: string): { mode: string | null; rest: string } {
    return parseLeadingSlash(raw, this.slashModes());
  }

  onKeydown(ev: KeyboardEvent): void {
    if (ev.isComposing || ev.keyCode === 229) return;
    if (this.slashMenuVisible() && this.filteredSlashModes().length > 0) {
      const list = this.filteredSlashModes();
      if (ev.key === 'ArrowDown') {
        ev.preventDefault();
        this.slashIndex.update((i) => (i + 1) % list.length);
        return;
      }
      if (ev.key === 'ArrowUp') {
        ev.preventDefault();
        this.slashIndex.update((i) => (i - 1 + list.length) % list.length);
        return;
      }
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        this.slashButtonOpen.set(false);
        if (this.slashQuery() !== null) this.setDraft('');
        return;
      }
      if (ev.key === 'Tab') {
        ev.preventDefault();
        const picked = list[this.slashIndex()] ?? list[0];
        if (picked) {
          this.setDraft(`${picked.command} `);
          this.slashButtonOpen.set(false);
        }
        return;
      }
      if (ev.key === 'Enter' && !ev.shiftKey) {
        const picked = list[this.slashIndex()] ?? list[0];
        if (this.slashButtonOpen() && this.slashQuery() === null && picked) {
          ev.preventDefault();
          this.slashButtonOpen.set(false);
          if (picked.isAction && picked.key === 'compact') {
            void this.compactChat();
            return;
          }
          if (picked.key === 'viz') {
            const cur = this.draft().trim();
            this.setDraft(cur ? `/viz ${cur}` : '/viz ');
            queueMicrotask(() => this.draftInput()?.nativeElement.focus());
            return;
          }
          this.stanceChange.emit(picked.key);
          this.toast.show(picked.key === 'discuss' ? 'Discuss mode' : `${picked.label} mode active`, 'info');
          return;
        }
        const parsed = this.parseLeadingSlash(this.draft().trim());
        // If user typed a partial slash like "/cr" or "/co" + Enter, run action or switch sticky mode directly
        if (this.slashQuery() !== null && !parsed.mode && picked) {
          ev.preventDefault();
          this.slashButtonOpen.set(false);
          if (picked.isAction && picked.key === 'compact') {
            this.setDraft('');
            void this.compactChat();
            return;
          }
          if (picked.key === 'viz') {
            this.setDraft('/viz ');
            queueMicrotask(() => this.draftInput()?.nativeElement.focus());
            return;
          }
          this.setDraft('');
          this.stanceChange.emit(picked.key);
          this.toast.show(picked.key === 'discuss' ? 'Discuss mode' : `${picked.label} mode active`, 'info');
          return;
        }
      }
    }

    if (ev.key === 'Enter' && !ev.shiftKey) {
      ev.preventDefault();
      this.submit();
    }
  }

  private dispatchTurn(
    cid: string,
    rawDraft: string,
    content: string,
    effectiveStance: string,
    selection?: string,
  ): void {
    this.ws.setChatError(cid, '');
    this.stickToBottom = true;
    const token: PendingSend = {
      chatId: cid,
      rawDraft,
      content,
      stance: effectiveStance,
      selection,
      prevCount: this.messages().length,
      sawRunning: false,
    };
    this.setPendingSend(cid, token);
    this.ws.clearChatStream(cid);
    this.send.emit({
      content,
      model: this.selectedModel(),
      smallModel: this.smallModel(),
      thinking: this.effectiveThinkingValue(),
      stance: effectiveStance,
      propose: this.propose(),
      fullSource: this.fullSource(),
      searchLibrary: this.searchLibrary(),
      libraryCollections: this.libraryCollections(),
      librarySources: this.librarySources(),
      linkedRefs: this.visibleLinkedRefs(),
      includeCurrentPage: this.includeCurrentPage(),
      contextPages: this.sortedContextPages(),
      includeAnnotations: this.includeAnnotations(),
      selectedAnnotationIds: this.selectedAnnotationIds(),
      selection,
    });
    // Guard against parent returning early without toggling `sending()` to true
    queueMicrotask(() => {
      if (this.getPendingSend(cid) === token && !token.sawRunning && this.chatId() === cid && !this.sending()) {
        this.setPendingSend(cid, null);
      }
    });
  }

  editQueuedMessage(msg: QueuedChatMessage): void {
    const cid = this.chatId();
    if (!cid) return;
    this.ws.removeQueuedChatMessage(cid, msg.id);
    const cur = this.draft().trim();
    const next = cur ? `${msg.rawDraft}\n\n${cur}` : msg.rawDraft;
    this.setDraft(next);
    queueMicrotask(() => this.draftInput()?.nativeElement.focus());
  }

  removeQueuedMessage(msgId: string): void {
    const cid = this.chatId();
    if (!cid) return;
    this.ws.removeQueuedChatMessage(cid, msgId);
  }

  clearQueue(): void {
    const cid = this.chatId();
    if (!cid) return;
    this.ws.clearChatQueue(cid);
  }

  resumeQueue(): void {
    const cid = this.chatId();
    if (!cid) return;
    this.ws.setChatQueuePaused(cid, false);
    if (!this.isRunning() && !this.getPendingSend(cid)) {
      const next = this.ws.shiftQueuedChatMessage(cid);
      if (next) this.dispatchTurn(cid, next.rawDraft, next.content, next.stance, next.selection);
    }
  }

  private enqueueOrDispatch(cid: string, raw: string, content: string, effectiveStance: string): void {
    const snapSel = this.selection().trim() || undefined;
    if (snapSel) this.selectionConsumed.emit();
    this.setDraft('');
    if (this.isRunning()) {
      const wasEmpty = this.queuedMessages().length === 0;
      this.ws.enqueueChatMessage(cid, { rawDraft: raw, content, stance: effectiveStance, selection: snapSel });
      if (wasEmpty) this.ws.setChatQueuePaused(cid, false);
      queueMicrotask(() => this.draftInput()?.nativeElement.focus());
      return;
    }
    this.dispatchTurn(cid, raw, content, effectiveStance, snapSel);
  }

  submit(): void {
    const raw = this.draft().trim();
    const cid = this.chatId();
    if (!raw || !cid) return;
    this.openMenu.set(null);
    this.stickToBottom = true;

    const parsed = this.parseLeadingSlash(raw);
    if (parsed.mode === 'compact') {
      this.setDraft('');
      void this.compactChat();
      return;
    }
    if (parsed.mode === 'viz') {
      if (!parsed.rest) {
        this.setDraft('/viz ');
        this.toast.show('Describe what to visualize after /viz', 'info');
        return;
      }
      this.enqueueOrDispatch(cid, raw, raw, this.normalizedStance());
      return;
    }
    if (parsed.mode && !parsed.rest) {
      this.stanceChange.emit(parsed.mode);
      this.setDraft('');
      const meta = this.slashModes().find((m) => m.key === parsed.mode);
      this.toast.show(parsed.mode === 'discuss' ? 'Discuss mode' : `${meta?.label ?? parsed.mode} mode active`, 'info');
      return;
    }

    const effectiveStance = parsed.mode ?? this.normalizedStance();
    const content = parsed.mode ? parsed.rest : raw;
    this.enqueueOrDispatch(cid, raw, content, effectiveStance);
  }

  async copyMessage(text: string): Promise<void> {
    await this.toast.copy(text, 'Message copied');
  }
}

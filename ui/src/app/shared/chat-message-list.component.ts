import { Component, inject, input, output } from '@angular/core';
import { type ChatVizEvent, formatMsgRotationNotice, isVizCommandText, stripVizCommandText } from '../core/chat-panel-helpers';
import { CiteModalService } from '../core/cite-modal.service';
import { citedItems, shortModelName } from '../core/ui-utils';
import type { ChatLiveTool } from '../core/workspace-state.service';
import { ChatToolTraceComponent } from './chat-tool-trace.component';
import { ChatVizCardComponent } from './chat-viz-card.component';
import { EvidenceMapComponent } from './evidence-map.component';
import { SafeMarkdownComponent } from './safe-markdown.component';

export interface MessageVizSlot {
  events: ChatVizEvent[];
  olderSlugs: Set<string>;
}

@Component({
  selector: 'lk-chat-message-list',
  standalone: true,
  imports: [ChatToolTraceComponent, ChatVizCardComponent, EvidenceMapComponent, SafeMarkdownComponent],
  template: `
    @if (messages().length === 0 && !isRunning() && !streamText()) {
      <div class="chat-empty">
        <p class="muted">
          {{ emptyHint() || (mode() === 'reader'
            ? 'Discuss this source. Type / for modes, /viz subagent, or /compact.'
            : mode() === 'manuscript'
              ? 'Ask about this manuscript, attached materials, or citations. Type / for modes, /viz subagent, or /compact.'
              : mode() === 'grading'
                ? 'Discuss across your selected manuscripts, research sources, and grading notes. Type / for modes, /viz subagent, or /compact.'
                : 'Discuss across your sources. Type / for modes, /viz subagent, or /compact.') }}
        </p>
      </div>
    }

    @for (m of messages(); track chatId() + ':' + $index) {
      <article class="msg" [class.user]="m['role'] === 'user'" [class.assistant]="m['role'] === 'assistant'" [class.notice]="m['role'] === 'notice'">
        @if (m['role'] === 'user') {
          @let userContent = String(m['content'] || '');
          @let isVizMsg = isVizCommandText(userContent);
          <div class="user-bubble">
            @if (isVizMsg || (m['stance'] && m['stance'] !== 'discuss' && m['stance'] !== 'ask')) {
              <div class="user-bubble-tags">
                @if (isVizMsg) {
                  <span class="slash-bubble-tag subagent-tag" title="Invokes the visualizer subagent">Subagent · /viz</span>
                }
                @if (m['stance'] && m['stance'] !== 'discuss' && m['stance'] !== 'ask') {
                  <span class="stance-tag slash-bubble-tag mode-tag" title="Discussion mode">Mode · /{{ m['stance'] }}</span>
                }
              </div>
            }
            <div class="user-text">
              <lk-safe-markdown
                [markdown]="isVizMsg ? stripVizCommandText(userContent) : userContent"
                [renderMermaid]="true"
                [preserveLineBreaks]="true"
              />
            </div>
          </div>
        } @else if (m['role'] === 'notice') {
          <div class="notice-line muted">{{ m['content'] }}</div>
        } @else {
          <div class="assistant-body prose">
            @if (formatMsgRotationNotice(m); as rotText) {
              <div class="rotation-notice muted" role="status">{{ rotText }}</div>
            }
            @if (msgBriefFailure(m); as failText) {
              <div class="brief-warn-banner" role="alert">⚠ {{ failText }}</div>
            }
            <lk-chat-tool-trace [tools]="msgTools(m)" [live]="false" />
            <lk-safe-markdown [markdown]="String(m['content'] || '')" [renderMermaid]="true" />
            @let vizSlot = messageVizByIndex()[$index];
            @if (vizSlot && vizSlot.events.length > 0) {
              @for (ve of vizSlot.events; track ve.proposal_id || (ve.action + ':' + ve.slug)) {
                <lk-chat-viz-card
                  [event]="ve"
                  [collapsedByDefault]="vizSlot.olderSlugs.has(ve.slug) && ve.action !== 'proposed'"
                  [showInsertInNote]="showInsertVizInNote()"
                  [showCopyLink]="mode() !== 'manuscript' && mode() !== 'grading'"
                  (openViz)="openChatViz.emit($event)"
                  (insertInNote)="insertVizInNote.emit($event)"
                  (linkToChat)="linkVizToChat.emit($event)"
                />
              }
            }
            @let cited = mode() === 'manuscript' || mode() === 'grading' ? [] : citedItems(String(m['content'] || ''));
            @if (mapped() === m) {
              @defer {
                <lk-evidence-map
                  [root]="cited[0]"
                  [also]="mappedAlso()"
                  (openRecord)="citeModal.openTarget($event)"
                  (start)="citeModal.openTarget('map:' + $event)"
                />
              }
            }
            <div class="msg-actions">
              @if (m['model']) {
                <span class="mono muted model-tag">
                  {{ shortModel(String(m['model'])) }}@if (m['thinking']) { · {{ m['thinking'] }}}
                </span>
              }
              @if (mode() !== 'manuscript') {
                <button type="button" class="ghost sm" (click)="sendToNote.emit(String(m['content'] || ''))">→ Note</button>
              }
              @if (mode() === 'synth' || mode() === 'grading') {
                <button type="button" class="ghost sm" (click)="createNote.emit(String(m['content'] || ''))">+ New Note</button>
              }
              @if (mode() === 'reader') {
                <button type="button" class="ghost sm" (click)="saveFinding.emit(String(m['content'] || ''))">Save finding</button>
              }
              @if (mode() === 'manuscript') {
                <button type="button" class="ghost sm" (click)="saveFinding.emit(String(m['content'] || ''))">Save review note</button>
              }
              @if (cited.length > 0) {
                <button
                  type="button"
                  class="ghost sm"
                  [attr.aria-expanded]="mapped() === m"
                  title="How the records this reply cites rest on each other"
                  (click)="toggleMap.emit({ msg: m, cited })"
                >
                  {{ mapped() === m ? 'Hide map' : 'Show as map' }}
                </button>
              }
              @if (m['session_id']) {
                <button
                  type="button"
                  class="ghost sm"
                  [disabled]="isRunning() || undoingMessageIndex() !== null"
                  (click)="undoSession.emit({ msg: m, index: $index })"
                >{{ undoingMessageIndex() === $index ? 'Undoing…' : 'Undo changes' }}</button>
              }
              <button type="button" class="ghost sm" (click)="copyMessage.emit(String(m['content'] || ''))">Copy</button>
            </div>
          </div>
        }
      </article>
    }

    @if (isRunning() || streamText() || streamTools().length > 0) {
      <article class="msg assistant streaming">
        <div class="assistant-body prose">
          <div class="stream-status">
            <span class="pulse-dot"></span>
            <span>{{ streamStatus() || 'Thinking…' }}</span>
          </div>
          <lk-chat-tool-trace [tools]="streamTools()" [live]="true" />
          @if (streamText()) {
            <lk-safe-markdown [markdown]="streamText()" [renderMermaid]="true" [streaming]="true" />
          }
        </div>
      </article>
    }
  `,
  styles: [`
    :host {
      display: flex;
      flex-direction: column;
      gap: 0.95rem;
      min-height: 100%;
    }
    .chat-empty {
      margin: auto;
      text-align: center;
      max-width: 360px;
      padding: 1.5rem 1rem;
    }
    .msg.user { display: flex; justify-content: flex-end; }
    .user-bubble {
      max-width: 82%;
      min-width: 0;
      padding: 0.55rem 0.85rem;
      border-radius: 12px 12px 3px 12px;
      background: var(--accent-soft);
      color: var(--text);
      border: 1px solid var(--border);
      word-break: break-word;
      overflow-wrap: anywhere;
    }
    .user-text { min-width: 0; }
    .user-bubble-tags {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.3rem;
      margin-bottom: 0.25rem;
    }
    .stance-tag {
      display: inline-block;
      font-family: var(--font-mono);
      font-size: 0.72rem;
      font-weight: 600;
      color: var(--accent);
      margin-bottom: 0.2rem;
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
    .notice-line {
      text-align: center;
      font-size: 0.8rem;
      padding: 0.25rem 0;
    }
    .assistant-body {
      max-width: 100%;
      padding: 0.15rem 0;
    }
    .rotation-notice {
      font-size: 0.75rem;
      padding: 0.22rem 0.5rem;
      margin-bottom: 0.45rem;
      border-radius: var(--radius-sm);
      background: var(--surface-2);
      border: 1px solid var(--border);
    }
    .brief-warn-banner {
      font-size: 0.78rem;
      padding: 0.35rem 0.55rem;
      margin-bottom: 0.5rem;
      border-radius: var(--radius-sm);
      background: var(--warn-bg, rgba(217, 119, 6, 0.12));
      color: var(--warn-fg, #b45309);
      border: 1px solid var(--warn-border, rgba(217, 119, 6, 0.35));
    }
    .msg-actions {
      display: flex;
      align-items: center;
      gap: 0.25rem;
      margin-top: 0.45rem;
      opacity: 0.78;
      transition: opacity 120ms ease;
    }
    .msg.assistant:hover .msg-actions { opacity: 1; }
    .model-tag { font-size: 0.72rem; margin-right: 0.35rem; }
    .stream-status {
      display: inline-flex;
      align-items: center;
      gap: 0.45rem;
      font-family: var(--font-ui);
      font-size: 0.8rem;
      color: var(--muted);
      margin-bottom: 0.4rem;
    }
    .pulse-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--accent);
      animation: lk-pulse 1.2s ease-in-out infinite;
    }
    @keyframes lk-pulse {
      0%, 100% { opacity: 0.35; }
      50% { opacity: 1; }
    }
  `],
})
export class ChatMessageListComponent {
  readonly citeModal = inject(CiteModalService);
  readonly String = String;
  readonly citedItems = citedItems;
  readonly shortModel = shortModelName;
  readonly formatMsgRotationNotice = formatMsgRotationNotice;
  readonly isVizCommandText = isVizCommandText;
  readonly stripVizCommandText = stripVizCommandText;

  readonly chatId = input<string>('');
  readonly mode = input<'reader' | 'synth' | 'manuscript' | 'grading'>('synth');
  readonly emptyHint = input<string>('');
  readonly messages = input<Record<string, unknown>[]>([]);
  readonly messageVizByIndex = input<MessageVizSlot[]>([]);
  readonly showInsertVizInNote = input<boolean>(false);
  readonly mapped = input<Record<string, unknown> | null>(null);
  readonly mappedAlso = input<string[]>([]);
  readonly undoingMessageIndex = input<number | null>(null);
  readonly isRunning = input<boolean>(false);
  readonly streamStatus = input<string>('');
  readonly streamText = input<string>('');
  readonly streamTools = input<ChatLiveTool[]>([]);

  readonly sendToNote = output<string>();
  readonly createNote = output<string>();
  readonly saveFinding = output<string>();
  readonly toggleMap = output<{ msg: Record<string, unknown>; cited: string[] }>();
  readonly undoSession = output<{ msg: Record<string, unknown>; index: number }>();
  readonly copyMessage = output<string>();
  readonly openChatViz = output<string>();
  readonly insertVizInNote = output<string>();
  readonly linkVizToChat = output<string>();

  msgTools(m: Record<string, unknown>): Record<string, unknown>[] {
    return (m['tools'] as Record<string, unknown>[] | undefined) ?? [];
  }

  msgBriefFailure(m: Record<string, unknown>): string {
    const found = this.msgTools(m).find(
      (t) => String(t['tool'] ?? '') === 'small-reader' && String(t['status'] ?? '') === 'error',
    );
    if (!found) return '';
    return String(found['title'] || found['error'] || 'Full-source brief failed');
  }
}

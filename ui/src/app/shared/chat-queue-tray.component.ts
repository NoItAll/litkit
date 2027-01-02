import { Component, input, output } from '@angular/core';
import { isVizCommandText, stripVizCommandText } from '../core/chat-panel-helpers';
import type { QueuedChatMessage } from '../core/workspace-state.service';

@Component({
  selector: 'lk-chat-queue-tray',
  standalone: true,
  template: `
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
              (click)="resumeQueue.emit()"
              title="Send the next queued message now"
            >
              Send next
            </button>
          }
          <button
            type="button"
            class="ghost sm queue-act-btn"
            (click)="clearQueue.emit()"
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
                (click)="editQueued.emit(q)"
                title="Move back into composer to edit"
              >
                Edit
              </button>
              <button
                type="button"
                class="ghost sm queue-item-btn"
                (click)="removeQueued.emit(q.id)"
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
  `,
  styles: [`
    :host { display: block; }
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
  `],
})
export class ChatQueueTrayComponent {
  readonly isVizCommandText = isVizCommandText;
  readonly stripVizCommandText = stripVizCommandText;

  readonly queuedMessages = input<QueuedChatMessage[]>([]);
  readonly queuePaused = input(false);
  readonly isRunning = input(false);

  readonly resumeQueue = output<void>();
  readonly clearQueue = output<void>();
  readonly editQueued = output<QueuedChatMessage>();
  readonly removeQueued = output<string>();
}

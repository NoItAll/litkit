import { Component, input, output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { FocusTrapDirective } from '../core/focus-trap';

@Component({
  selector: 'lk-workspace-chat-list',
  standalone: true,
  imports: [FormsModule, FocusTrapDirective],
  template: `
    <section class="rail-group">
      <div class="row between group-head">
        <button type="button" class="group-toggle" (click)="collapsedChange.emit(!collapsed())">
          <span class="chev">{{ collapsed() ? '▸' : '▾' }}</span>
          <span class="sec-lbl">Chats ({{ chats().length }})</span>
        </button>
        <button type="button" class="ghost sm tiny-btn" [disabled]="creatingChat()" (click)="createChat.emit()">
          + Chat
        </button>
      </div>

      @if (!collapsed()) {
        @if (chats().length === 0) {
          <div class="rail-empty muted">
            @if (filterActive()) {
              No matching chats.
            } @else if (showAllActionLabel()) {
              <div>{{ emptyLabel() }}</div>
              <div class="rail-empty-actions">
                <button type="button" class="ghost sm tiny-btn" (click)="showAll.emit()">
                  {{ showAllActionLabel() }}
                </button>
              </div>
            } @else {
              {{ emptyLabel() }}
            }
          </div>
        } @else {
          <div class="group-list" role="list" [attr.aria-label]="listAriaLabel()">
            @for (ch of chats(); track ch['id']) {
              @let cid = String(ch['id']);
              <div
                class="chat-item"
                role="listitem"
                [class.active]="activeChatId() === cid && chatVisible()"
              >
                @if (renamingChatId() === cid) {
                  <form
                    class="chat-rename-form"
                    lkFocusTrap
                    [trapEscape]="true"
                    (escapeClose)="cancelRename.emit()"
                    (ngSubmit)="submitRename.emit(cid)"
                  >
                    <input
                      type="text"
                      [ngModel]="renameChatTitle()"
                      (ngModelChange)="renameTitleChange.emit($event)"
                      name="renameChatTitle"
                      class="filter-input"
                      placeholder="Chat title…"
                      aria-label="Chat title"
                      data-autofocus
                    />
                    <div class="row between">
                      <button type="button" class="ghost sm tiny-btn" (click)="cancelRename.emit()">Cancel</button>
                      <button
                        type="submit"
                        class="primary sm tiny-btn"
                        [disabled]="!renameChatTitle().trim() || renamingChatBusy()"
                      >
                        Save
                      </button>
                    </div>
                  </form>
                } @else {
                  <button
                    type="button"
                    class="chat-select"
                    [attr.aria-current]="activeChatId() === cid ? 'true' : null"
                    (click)="selectChat.emit(cid)"
                    (dblclick)="startRename.emit({ chat: ch, event: $event })"
                    title="Double-click to rename chat"
                  >
                    <span class="chat-title">{{ ch['title'] || defaultTitle() }}</span>
                    <span class="chat-meta muted">{{ metaSummary()(ch) }}</span>
                  </button>

                  @if (confirmDeleteChatId() === cid) {
                    <div class="delete-confirm">
                      <button type="button" class="danger sm tiny-btn" (click)="deleteChat.emit(cid)">Del</button>
                      <button type="button" class="ghost sm tiny-btn" (click)="confirmDeleteChange.emit('')">✕</button>
                    </div>
                  } @else {
                    <button
                      type="button"
                      class="ghost sm chat-act-btn"
                      (click)="startRename.emit({ chat: ch, event: $event })"
                      aria-label="Rename chat"
                      title="Rename chat"
                    >
                      ✎
                    </button>
                    <button
                      type="button"
                      class="ghost sm chat-del"
                      (click)="confirmDeleteChange.emit(cid)"
                      aria-label="Delete chat"
                      title="Delete chat"
                    >
                      ×
                    </button>
                  }
                }
              </div>
            }
          </div>
        }
      }
    </section>
  `,
  styles: [`
    :host { display: block; }
    .rail-group { display: flex; flex-direction: column; gap: 0.25rem; }
    .group-head { padding: 0.1rem 0.15rem; align-items: center; }
    .sec-lbl {
      font-size: 0.7rem;
      font-weight: 650;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--muted);
    }
    .group-toggle {
      display: inline-flex;
      align-items: center;
      gap: 0.28rem;
      min-height: 22px;
      padding: 0.05rem 0.2rem;
      border: 0;
      background: transparent;
      color: var(--muted);
    }
    .group-toggle:hover { color: var(--text); }
    .chev { font-size: 0.75rem; width: 10px; }
    .tiny-btn { min-height: 22px; padding: 0.06rem 0.38rem; font-size: 0.72rem; }
    .filter-input { width: 100%; min-height: 28px; font-size: 0.82rem; }
    .group-list { display: flex; flex-direction: column; gap: 2px; }
    .rail-empty {
      padding: 0.55rem 0.4rem;
      text-align: center;
      font-size: 0.79rem;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 0.35rem;
    }
    .rail-empty-actions {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 0.35rem;
      flex-wrap: wrap;
    }
    .chat-item {
      display: flex;
      align-items: center;
      gap: 0.2rem;
      border-radius: var(--radius-sm);
      border: 1px solid transparent;
      padding: 0.08rem 0.16rem 0.08rem 0.08rem;
    }
    .chat-item:hover { background: var(--hover); }
    .chat-item.active { background: var(--accent-soft); border-color: var(--border); }
    .chat-select {
      flex: 1 1 auto;
      min-width: 0;
      min-height: 0;
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: 0.1rem;
      padding: 0.32rem 0.4rem;
      border: 0;
      background: transparent;
      text-align: left;
      white-space: normal;
    }
    .chat-select:hover { background: transparent; }
    .chat-title {
      font-size: 0.83rem;
      font-weight: 560;
      color: var(--text);
      line-height: 1.25;
      width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .chat-item.active .chat-title { color: var(--accent); }
    .chat-meta {
      font-size: 0.71rem;
      width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .chat-del, .chat-act-btn {
      flex: 0 0 auto;
      min-width: 22px;
      min-height: 22px;
      padding: 0;
      font-size: 0.85rem;
      opacity: 0.5;
    }
    .chat-item:hover .chat-del,
    .chat-item:hover .chat-act-btn,
    .chat-item:focus-within .chat-del,
    .chat-item:focus-within .chat-act-btn { opacity: 1; }
    .chat-del:hover { color: var(--danger-fg); background: var(--danger-bg); }
    .chat-act-btn:hover { color: var(--accent); background: var(--accent-soft); }
    .chat-rename-form {
      flex: 1 1 auto;
      display: flex;
      flex-direction: column;
      gap: 0.3rem;
      padding: 0.32rem;
    }
    .delete-confirm { display: flex; align-items: center; gap: 2px; flex: 0 0 auto; }
  `],
})
export class WorkspaceChatListComponent {
  readonly String = String;

  readonly chats = input<Record<string, unknown>[]>([]);
  readonly activeChatId = input<string>('');
  readonly chatVisible = input<boolean>(true);
  readonly collapsed = input<boolean>(false);
  readonly creatingChat = input<boolean>(false);
  readonly renamingChatId = input<string>('');
  readonly renamingChatBusy = input<boolean>(false);
  readonly renameChatTitle = input<string>('');
  readonly confirmDeleteChatId = input<string>('');
  readonly emptyLabel = input<string>('No chats yet.');
  readonly filterActive = input<boolean>(false);
  readonly showAllActionLabel = input<string>('');
  readonly metaSummary = input<(ch: Record<string, unknown>) => string>(() => '');
  readonly defaultTitle = input<string>('Chat session');
  readonly listAriaLabel = input<string>('Saved chats');

  readonly collapsedChange = output<boolean>();
  readonly createChat = output<void>();
  readonly selectChat = output<string>();
  readonly startRename = output<{ chat: Record<string, unknown>; event: Event }>();
  readonly cancelRename = output<void>();
  readonly submitRename = output<string>();
  readonly renameTitleChange = output<string>();
  readonly confirmDeleteChange = output<string>();
  readonly deleteChat = output<string>();
  readonly showAll = output<void>();
}

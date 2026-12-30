import { Component, ElementRef, input, output, viewChild } from '@angular/core';
import { isDraftChat } from '../core/chat-scope';
import { DocChatController } from '../core/doc-chat';
import { truncateText } from '../core/ui-utils';
import { ChatPanelComponent } from './chat-panel.component';
import { ExportMenuComponent } from './export-menu.component';

/** Thin presentational document-chat pane shared by PapersComponent and GradingComponent. */
@Component({
  selector: 'lk-doc-chat-pane',
  standalone: true,
  imports: [ChatPanelComponent, ExportMenuComponent],
  template: `
    <div class="doc-chat-bar row between">
      <div class="pop-anchor reader-hist-anchor">
        <button
          type="button"
          class="ghost sm reader-hist-btn"
          [class.active-btn]="ctrl().historyOpen()"
          [attr.aria-expanded]="ctrl().historyOpen()"
          (click)="ctrl().toggleHistory($event)"
          [title]="ctrl().mode === 'reader' ? 'Browse and switch past chats for this source' : 'Browse and switch past chats for this dossier'"
        >
          <span class="reader-hist-lbl">{{ ctrl().chat() ? ctrl().chatLabel(ctrl().chat()!) : 'Chats' }}</span>
          <span class="mono muted">({{ ctrl().chats().length }}) ▾</span>
        </button>

        @if (ctrl().historyOpen()) {
          <div class="reader-hist-pop" role="region" [attr.aria-label]="ctrl().mode === 'reader' ? 'Past source chats' : 'Past dossier chats'" (click)="$event.stopPropagation()">
            <div class="row between reader-hist-head">
              <span class="pop-title">Chat History ({{ ctrl().chats().length }})</span>
              <button type="button" class="primary sm" [disabled]="ctrl().createDisabled()" (click)="ctrl().startNewChat()">
                {{ ctrl().creating() ? 'Starting…' : '+ New chat' }}
              </button>
            </div>
            @if (ctrl().chats().length === 0) {
              <div class="muted reader-hist-empty">No past chats yet.</div>
            } @else {
              <div class="reader-hist-list" role="list" [attr.aria-label]="ctrl().mode === 'reader' ? 'Past source chats' : 'Past dossier chats'">
                @for (ch of ctrl().chats(); track String(ch['id'])) {
                  <div class="reader-hist-item" role="listitem" [class.active]="String(ctrl().chat()?.['id'] || '') === String(ch['id'])">
                    <button
                      type="button"
                      class="reader-hist-select"
                      [disabled]="ctrl().interactionBlocked()"
                      [attr.aria-current]="String(ctrl().chat()?.['id'] || '') === String(ch['id']) ? 'true' : null"
                      (click)="ctrl().selectChat(ch)"
                    >
                      <span class="reader-hist-title">{{ ctrl().chatLabel(ch) }}</span>
                      <span class="reader-hist-meta muted">{{ ctrl().chatMeta(ch) }}</span>
                    </button>
                    @if (ctrl().confirmDeleteId() === String(ch['id'])) {
                      <div class="row reader-hist-del-confirm">
                        <button type="button" class="danger sm tiny-btn" [disabled]="ctrl().deleteConfirmDisabled()" (click)="ctrl().deleteChat(String(ch['id']))">
                          {{ ctrl().deletingId() === String(ch['id']) ? '…' : 'Del' }}
                        </button>
                        <button type="button" class="ghost sm tiny-btn" [disabled]="ctrl().deletingId() !== ''" (click)="ctrl().confirmDeleteId.set('')">✕</button>
                      </div>
                    } @else {
                      <button type="button" class="ghost sm reader-hist-del" [disabled]="ctrl().interactionBlocked()" (click)="ctrl().confirmDeleteId.set(String(ch['id']))" aria-label="Delete chat" title="Delete chat">×</button>
                    }
                  </div>
                }
              </div>
            }
          </div>
        }
      </div>

      <div class="row nowrap chat-bar-actions">
        @if (ctrl().chat(); as activeCh) {
          @if (!isDraftChat(activeCh) && String(activeCh['id'] || '')) {
            <lk-export-menu kind="chat" [entityId]="String(activeCh['id'])" [compact]="true" />
          }
        }
        <button
          type="button"
          class="sm new-chat-btn"
          [disabled]="ctrl().createDisabled()"
          (click)="ctrl().startNewChat()"
          [title]="ctrl().mode === 'reader' ? 'Start a new chat session on this source' : 'Start a new chat session on this dossier'"
        >
          {{ ctrl().creating() ? 'Starting…' : '+ New chat' }}
        </button>
      </div>
    </div>

    @if (ctrl().selection()) {
      <div class="sel-ctx-bar row between">
        <span class="chip sel-ctx-chip" [title]="ctrl().selection()">
          <span class="sel-ctx-txt">Selection: “{{ truncateSel(ctrl().selection()) }}”</span>
          <button type="button" class="chip-x" (click)="ctrl().selection.set('')" aria-label="Remove attached passage" title="Remove attached passage">×</button>
        </span>
      </div>
    }

    <div class="chat-panel-box" #chatPanelBox>
      <lk-chat-panel
        [mode]="ctrl().mode"
        [chat]="ctrl().chat()"
        [selectedModel]="ctrl().model()"
        [smallModel]="ctrl().smallModel()"
        [thinking]="ctrl().thinking()"
        [stance]="ctrl().stance()"
        [propose]="ctrl().propose()"
        [fullSource]="ctrl().fullSource()"
        [searchLibrary]="ctrl().searchLibrary()"
        [libraryCollections]="ctrl().libraryCollections()"
        [librarySources]="ctrl().librarySources()"
        [excludeSourceId]="excludeSourceId()"
        [sending]="ctrl().sending()"
        [contextChips]="contextChips()"
        [linkedRefs]="ctrl().linkedRefs()"
        [selection]="ctrl().selection()"
        [currentPage]="currentPage()"
        [totalPages]="totalPages()"
        [pageLabels]="pageLabels()"
        [annotations]="annotations()"
        [includeCurrentPage]="ctrl().includeCurrentPage()"
        [contextPages]="ctrl().activeContextPages()"
        [includeAnnotations]="ctrl().includeAnnotations()"
        [selectedAnnotationIds]="ctrl().selectedAnnotationIds()"
        [showInsertVizInNote]="showInsertVizInNote()"
        [emptyHint]="emptyHint()"
        (modelChange)="ctrl().onModelChange($event)"
        (smallModelChange)="ctrl().onSmallModelChange($event)"
        (thinkingChange)="ctrl().onThinkingChange($event)"
        (stanceChange)="ctrl().stance.set($event)"
        (proposeChange)="ctrl().propose.set($event)"
        (fullSourceChange)="ctrl().fullSource.set($event)"
        (searchLibraryChange)="ctrl().onSearchLibraryChange($event)"
        (libraryScopeChange)="ctrl().onLibraryScopeChange($event)"
        (linkedRefsChange)="ctrl().onLinkedRefsChange($event)"
        (includeCurrentPageChange)="ctrl().onIncludeCurrentPageChange($event)"
        (contextPagesChange)="ctrl().onContextPagesChange($event)"
        (includeAnnotationsChange)="ctrl().onIncludeAnnotationsChange($event)"
        (selectedAnnotationIdsChange)="ctrl().selectedAnnotationIds.set($event)"
        (chatUpdated)="ctrl().onChatUpdated($event)"
        (selectionConsumed)="ctrl().selection.set('')"
        (send)="ctrl().sendTurn($event)"
        (stop)="ctrl().stopChat()"
        (sendToNote)="sendToNote.emit($event)"
        (saveFinding)="saveFinding.emit($event)"
        (insertVizInNote)="insertVizInNote.emit($event)"
      />
    </div>
  `,
  styles: [`
    :host { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; padding: 0.5rem 0.65rem 0.65rem; gap: 0.4rem; }
    .doc-chat-bar { position: relative; flex: 0 0 auto; flex-wrap: nowrap; gap: 0.4rem; padding-bottom: 0.25rem; border-bottom: 1px solid var(--border); }
    .chat-bar-actions { gap: 0.3rem; flex: 0 0 auto; }
    .new-chat-btn { flex: 0 0 auto; }
    .sel-ctx-bar { flex: 0 0 auto; }
    .sel-ctx-chip { display: inline-flex; align-items: center; gap: 0.35rem; max-width: 100%; background: var(--accent-soft); color: var(--accent); border-color: transparent; }
    .sel-ctx-txt { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .chip-x { border: 0; background: transparent; color: inherit; min-height: 0; padding: 0 0.15rem; font-size: 0.9rem; line-height: 1; }
    .reader-hist-anchor { position: static; min-width: 0; flex: 1 1 auto; }
    .reader-hist-btn { max-width: 100%; justify-content: flex-start; gap: 0.35rem; font-size: 0.8rem; }
    .reader-hist-lbl { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 240px; font-weight: 560; }
    .reader-hist-pop { position: absolute; left: 0; top: calc(100% + 4px); z-index: 45; width: min(340px, calc(100% - 16px)); max-height: 320px; display: flex; flex-direction: column; background: var(--surface); border: 1px solid var(--border-strong); border-radius: var(--radius); box-shadow: var(--shadow-md); overflow: hidden; }
    .reader-hist-head { padding: 0.45rem 0.6rem; border-bottom: 1px solid var(--border); background: var(--surface-2); }
    .pop-title { font-size: 0.8rem; font-weight: 600; color: var(--text); }
    .reader-hist-empty { padding: 0.75rem; font-size: 0.82rem; text-align: center; }
    .reader-hist-list { overflow-y: auto; padding: 0.3rem; display: flex; flex-direction: column; gap: 2px; }
    .reader-hist-item { display: flex; align-items: center; gap: 0.2rem; border-radius: var(--radius-sm); border: 1px solid transparent; padding: 0.08rem 0.16rem 0.08rem 0.08rem; }
    .reader-hist-item:hover { background: var(--hover); }
    .reader-hist-item.active { background: var(--accent-soft); border-color: var(--border); }
    .reader-hist-select { flex: 1 1 auto; min-width: 0; min-height: 0; display: flex; flex-direction: column; align-items: flex-start; gap: 0.1rem; padding: 0.3rem 0.4rem; border: 0; background: transparent; text-align: left; white-space: normal; }
    .reader-hist-select:hover { background: transparent; }
    .reader-hist-title { font-size: 0.82rem; font-weight: 560; color: var(--text); width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .reader-hist-item.active .reader-hist-title { color: var(--accent); }
    .reader-hist-meta { font-size: 0.71rem; }
    .reader-hist-del { flex: 0 0 auto; min-width: 22px; min-height: 22px; padding: 0; font-size: 0.9rem; color: var(--muted); }
    .reader-hist-item:hover .reader-hist-del, .reader-hist-del:focus-visible { color: var(--text); }
    .reader-hist-del:hover { color: var(--danger-fg); background: var(--danger-bg); }
    .reader-hist-del-confirm { gap: 2px; flex: 0 0 auto; }
    .chat-panel-box { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; }
  `],
})
export class DocChatPaneComponent {
  readonly ctrl = input.required<DocChatController>();
  readonly excludeSourceId = input<string>('');
  readonly contextChips = input<string[]>([]);
  readonly currentPage = input<number | null>(null);
  readonly totalPages = input<number>(0);
  readonly pageLabels = input<string[]>([]);
  readonly annotations = input<Record<string, unknown>[]>([]);
  readonly showInsertVizInNote = input<boolean>(false);
  readonly emptyHint = input<string>('');
  readonly sendToNote = output<string>();
  readonly saveFinding = output<string>();
  readonly insertVizInNote = output<string>();

  readonly String = String;
  readonly isDraftChat = isDraftChat;
  private readonly chatPanelBox = viewChild<ElementRef<HTMLElement>>('chatPanelBox');

  truncateSel(s: string): string { return truncateText(s, 56, { trim: true }); }
  focusInput(): void { this.chatPanelBox()?.nativeElement.querySelector<HTMLTextAreaElement>('textarea')?.focus(); }
}

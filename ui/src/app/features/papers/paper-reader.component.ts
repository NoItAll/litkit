import { Component, afterRenderEffect, inject, viewChild } from '@angular/core';
import { RouterLink } from '@angular/router';
import { AnnotationsOverviewComponent } from '../../shared/annotations-overview.component';
import { DocChatPaneComponent } from '../../shared/doc-chat-pane.component';
import { ExportMenuComponent } from '../../shared/export-menu.component';
import { READER_SHELL_STYLES } from '../../shared/reader-shell.styles';
import { SourceViewerComponent } from '../../shared/source-viewer.component';
import { SplitHandleComponent } from '../../shared/split-handle.component';
import { PaperClaimPopoverComponent } from './paper-claim-popover.component';
import { PaperClaimsTabComponent } from './paper-claims-tab.component';
import { PaperCodePopoverComponent } from './paper-code-popover.component';
import { PaperCodesTabComponent } from './paper-codes-tab.component';
import { PaperDrawersComponent } from './paper-drawers.component';
import { PaperExtractPopoverComponent } from './paper-extract-popover.component';
import { PaperProfileTabComponent } from './paper-profile-tab.component';
import { PapersStore } from './papers.store';

@Component({
  selector: 'lk-paper-reader',
  standalone: true,
  imports: [
    RouterLink,
    ExportMenuComponent,
    DocChatPaneComponent,
    SplitHandleComponent,
    SourceViewerComponent,
    AnnotationsOverviewComponent,
    PaperDrawersComponent,
    PaperClaimPopoverComponent,
    PaperCodePopoverComponent,
    PaperExtractPopoverComponent,
    PaperCodesTabComponent,
    PaperProfileTabComponent,
    PaperClaimsTabComponent,
  ],
  template: `
    <div class="reader-shell">
      @if (store.selected(); as sel) {
        <header class="reader-toolbar">
          <div class="tb-left">
            <button type="button" class="ghost sm" (click)="store.backToLibrary()">← Library</button>
            <div class="tb-title-wrap">
              <div class="tb-title" [title]="String(sel['title'] || '')">{{ sel['title'] }}</div>
              <div class="tb-sub muted">{{ store.sourceShortSub(sel) }}</div>
            </div>
          </div>

          <div class="tb-right">
            <button type="button" class="sm" [class.active-btn]="store.panelOpen()" (click)="store.panelOpen.set(!store.panelOpen())">Panel</button>

            <div class="pop-anchor">
              <button type="button" class="ghost sm more-btn" aria-label="More source options" (click)="store.toggleMoreMenu($event)">⋯</button>
              @if (store.moreMenuOpen()) {
                <div class="popover-menu" role="menu" (click)="$event.stopPropagation()">
                  <button
                    type="button"
                    class="menu-item"
                    role="menuitem"
                    [disabled]="store.autoNamingId() === String(sel['id'])"
                    (click)="store.autoNameSource(sel)"
                  >
                    {{ store.autoNamingId() === String(sel['id']) ? 'Auto-naming…' : 'Auto-name from content' }}
                  </button>
                  <button type="button" class="menu-item" role="menuitem" (click)="store.openDrawer('meta', sel)">Edit metadata &amp; slug</button>
                  <button type="button" class="menu-item" role="menuitem" (click)="store.openDrawer('collections', sel)">Collections</button>
                  <a class="menu-item" role="menuitem" routerLink="/knowledge/viz" [queryParams]="{ map: sel['id'] }">What this source supports</a>
                  <div class="menu-export">
                    <lk-export-menu [kind]="String(sel['kind'])" [entityId]="String(sel['id'])" [compact]="true" [includePdf]="Number(sel['pages'] || 0) > 0" />
                  </div>
                  <button type="button" class="menu-item danger-item" role="menuitem" (click)="store.openDrawer('delete', sel)">Delete…</button>
                </div>
              }
            </div>
          </div>
        </header>

        <lk-paper-drawers [source]="sel" />

        <div
          class="reader-body"
          [class.split-dragging]="store.splitDragging()"
          [style.--reader-left-pct]="store.leftPanePct() + '%'"
        >
          <div class="reader-left" [class.full-width]="!store.panelOpen()">
            <lk-paper-claim-popover [source]="sel" />
            <lk-paper-code-popover [source]="sel" />

            <lk-source-viewer
              [source]="sel"
              mode="paper"
              [jumpTarget]="store.viewerJump()"
              [refreshTick]="store.viewerRefreshTick()"
              [codedLines]="store.viewerCodedLines()"
              [showAddPageToChat]="true"
              (annotationsChange)="store.annotations.set($event)"
              (pageChange)="store.onViewerPageChange($event)"
              (discussSelection)="store.onViewerDiscuss($event, sel)"
              (codeSelection)="store.onViewerCode($event, sel)"
              (codePillClick)="store.panelOpen.set(true); store.readerTab.set('codes')"
              (createClaim)="store.onViewerCreateClaim($event, sel)"
              (annotationAction)="store.openClaimDraftFromAnnotation(sel, $event)"
              (addPageToChat)="store.onViewerAddPageToChat($event, sel)"
            />
          </div>

          @if (store.panelOpen()) {
            <lk-split-handle
              [pct]="store.leftPanePct()"
              [storageKey]="store.splitStorageKey"
              [defaultPct]="store.splitDefaultPct"
              ariaLabel="Resize document and side panel"
              (pctChange)="store.leftPanePct.set($event)"
              (draggingChange)="store.splitDragging.set($event)"
            />
            <aside class="reader-right" aria-label="Reader companion panel">
              <div class="panel-head">
                <nav class="panel-tabs" role="tablist" aria-label="Source companion views">
                  <button type="button" role="tab" [class.active]="store.readerTab() === 'chat'" [attr.aria-selected]="store.readerTab() === 'chat'" (click)="store.openReaderChatTab(sel)">Chat</button>
                  <button
                    type="button"
                    role="tab"
                    [class.active]="store.readerTab() === 'highlights'"
                    [attr.aria-selected]="store.readerTab() === 'highlights'"
                    [title]="store.commentedAnnotationsCount() > 0 ? store.annotations().length + ' highlights · ' + store.commentedAnnotationsCount() + ' with comments' : 'Highlights & annotation comments'"
                    (click)="store.readerTab.set('highlights')"
                  >
                    Highlights @if (store.annotations().length > 0) { ({{ store.annotations().length }}) }
                  </button>
                  <button type="button" role="tab" [class.active]="store.readerTab() === 'claims'" [attr.aria-selected]="store.readerTab() === 'claims'" (click)="store.readerTab.set('claims')">
                    Claims @if (store.sourceClaims().length > 0) { ({{ store.sourceClaims().length }}) }
                  </button>
                  <button type="button" role="tab" [class.active]="store.readerTab() === 'profile'" [attr.aria-selected]="store.readerTab() === 'profile'" (click)="store.readerTab.set('profile')">Profile</button>
                  <button type="button" role="tab" [class.active]="store.readerTab() === 'codes'" [attr.aria-selected]="store.readerTab() === 'codes'" (click)="store.readerTab.set('codes')">
                    Codes @if (store.activeSourceCodes().length > 0) { ({{ store.activeSourceCodes().length }}) }
                  </button>
                </nav>

                <lk-paper-extract-popover [source]="sel" />
              </div>

              <div class="panel-body">
                @if (store.readerPanelError()) {
                  <div class="alert row between panel-err-bar" role="alert">
                    <span>{{ store.readerPanelError() }}</span>
                    <button type="button" class="sm" (click)="store.refreshReaderPanels(String(sel['id']))">Retry</button>
                  </div>
                }

                @if (store.readerTab() === 'chat') {
                  <lk-doc-chat-pane
                    [ctrl]="store.docChat"
                    [excludeSourceId]="String(sel['id'] || '')"
                    [contextChips]="store.chatContextChips()"
                    [currentPage]="Number(sel['pages'] ?? 0) > 0 ? store.page() : null"
                    [totalPages]="Number(sel['pages'] ?? 0)"
                    [pageLabels]="store.sourcePageLabels(sel)"
                    [annotations]="store.annotations()"
                    [showInsertVizInNote]="true"
                    emptyHint="Discuss this source, or type / for modes, /viz (visualizer subagent), or /compact (locked to this source by default; enable Search library in options to cross-read)."
                    (sendToNote)="store.appendTextToNote($event, sel)"
                    (saveFinding)="store.openClaimDraftFromChat($event, sel)"
                    (insertVizInNote)="store.appendTextToNote('[[viz:' + $event + ']]', sel)"
                  />
                }

                @if (store.readerTab() === 'codes') {
                  <lk-paper-codes-tab [source]="sel" />
                }

                @if (store.readerTab() === 'highlights') {
                  <div class="panel-scroll">
                    <lk-annotations-overview
                      [annotations]="store.annotations()"
                      [source]="sel"
                      mode="paper"
                      (jump)="store.jumpToAnnotation($event)"
                      (promote)="store.openClaimDraftFromAnnotation(sel, $event)"
                      (changed)="store.viewerRefreshTick.update(n => n + 1)"
                    />
                  </div>
                }

                @if (store.readerTab() === 'profile') {
                  <lk-paper-profile-tab [source]="sel" />
                }

                @if (store.readerTab() === 'claims') {
                  <lk-paper-claims-tab [source]="sel" />
                }
              </div>
            </aside>
          }
        </div>
      } @else {
        <div class="page-wrap">
          @if (store.loadingSources()) {
            <div class="empty">Loading source…</div>
          } @else if (store.libraryError()) {
            <div class="alert row between" role="alert">
              <span>Could not load this source: {{ store.libraryError() }}</span>
              <div class="row">
                <button type="button" class="sm" (click)="store.loadLibrary()">Retry</button>
                <button type="button" class="ghost sm" (click)="store.backToLibrary()">Return to Library</button>
              </div>
            </div>
          } @else {
            <div class="empty">
              Source not found.
              <button type="button" class="link-btn" (click)="store.backToLibrary()">Return to Library</button>
            </div>
          }
        </div>
      }
    </div>
  `,
  styles: [
    READER_SHELL_STYLES,
    `
      :host { display: block; height: 100%; }
      .tb-title-wrap { min-width: 0; flex: 1 1 auto; }
      .tb-title { font-weight: 620; font-size: 0.94rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .tb-sub { font-size: 0.76rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .more-btn { padding: 0 0.45rem; font-size: 1rem; line-height: 1; }
      .pop-anchor { position: relative; }
      .popover-menu {
        position: absolute;
        right: 0;
        top: calc(100% + 4px);
        z-index: 40;
        min-width: 185px;
        background: var(--surface);
        border: 1px solid var(--border);
        border-radius: var(--radius);
        box-shadow: var(--shadow-md);
        padding: 0.3rem;
        display: flex;
        flex-direction: column;
        gap: 2px;
      }
      .menu-item { justify-content: flex-start; width: 100%; border: 0; background: transparent; min-height: 29px; padding: 0.25rem 0.55rem; font-size: 0.83rem; font-weight: 450; }
      .menu-item:hover { background: var(--hover); }
      .danger-item { color: var(--danger-fg); }
      .menu-export { padding: 0.2rem 0.35rem; }
      .panel-body { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
      .panel-scroll { position: relative; flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 0.9rem 1rem 1.5rem; }
      .panel-err-bar { margin: 0.5rem 0.75rem 0; flex: 0 0 auto; }
      .panel-tabs button:focus-visible { outline-offset: -2px; }
      @media (max-width: 960px) {
        .reader-body { flex-direction: column; }
        .reader-left, .reader-right { flex: 1 1 50%; }
        .split-handle { display: none; }
        .reader-right { border-left: 0; border-top: 1px solid var(--border); }
      }
    `,
  ],
})
export class PaperReaderComponent {
  readonly store = inject(PapersStore);
  readonly String = String;
  readonly Number = Number;

  readonly docChatPane = viewChild(DocChatPaneComponent);
  readonly codePopover = viewChild(PaperCodePopoverComponent);
  readonly claimsTab = viewChild(PaperClaimsTabComponent);

  constructor() {
    let lastChatTick = 0;
    afterRenderEffect(() => {
      const tick = this.store.chatFocusTick();
      const open = this.store.panelOpen() && this.store.readerTab() === 'chat';
      const pane = this.docChatPane();
      if (tick > 0 && tick !== lastChatTick && open && pane) {
        lastChatTick = tick;
        pane.focusInput();
      }
    });
  }

  focusCodeFilter(): void {
    this.codePopover()?.focusFilter();
  }

  focusNewAim(): void {
    this.claimsTab()?.focusNewAim();
  }
}

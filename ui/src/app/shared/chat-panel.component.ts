import { Component, ElementRef, HostListener, OnDestroy, afterRenderEffect, computed, effect, inject, input, output, signal, untracked, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ApiService } from '../core/api.service';
import { CiteModalService } from '../core/cite-modal.service';
import { EventsService } from '../core/events.service';
import { ToastService } from '../core/toast.service';
import { ChatLiveStream, ChatLiveTool, QueuedChatMessage, WorkspaceStateService } from '../core/workspace-state.service';
import { citedItems, extractError, shortModelName } from '../core/ui-utils';
import { formatPageRef, resolvePageLabelInput } from '../core/page-labels';
import { ChatVizCardComponent, type ChatVizEvent } from './chat-viz-card.component';
import { EvidenceMapComponent } from './evidence-map.component';
import { ModelPickerComponent } from './model-picker.component';
import { SafeMarkdownComponent } from './safe-markdown.component';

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

export function parsePageSelectionInput(raw: string, totalPages: number, pageLabels: string[] = []): number[] {
  if (!Number.isFinite(totalPages) || totalPages <= 0) return [];
  const maxPg = Math.floor(totalPages);
  const srcObj = { pages: maxPg, page_labels: pageLabels };
  const resolveOne = (tok: string): number | null => {
    const clean = tok.trim().replace(/^pp?\.?\s*/i, '');
    if (!clean) return null;
    if (pageLabels.length > 0) {
      const resolved = resolvePageLabelInput(srcObj, clean);
      if (resolved !== null && resolved >= 1 && resolved <= maxPg) return resolved;
    }
    const stripped = clean.startsWith('#') ? clean.slice(1) : clean;
    if (/^\d+$/.test(stripped)) {
      const n = Number(stripped);
      if (Number.isInteger(n) && n >= 1 && n <= maxPg) return n;
    }
    return null;
  };
  const out = new Set<number>();
  const addTokenOrRange = (tok: string): void => {
    const clean = tok.trim();
    if (!clean || out.size >= 12) return;
    // Try exact single-page / label resolution first (handles hyphenated labels like "A-1")
    const direct = resolveOne(clean);
    if (direct !== null) {
      out.add(direct);
      return;
    }
    const rangeMatch = clean.match(/^([^\s–-]+)\s*[-–]\s*([^\s–-]+)$/);
    if (rangeMatch) {
      const a = resolveOne(rangeMatch[1]);
      const b = resolveOne(rangeMatch[2]);
      if (a !== null && b !== null) {
        const lo = Math.min(a, b);
        const hi = Math.max(a, b);
        for (let p = lo; p <= hi && out.size < 12; p++) out.add(p);
      }
    }
  };
  for (const part of String(raw || '').split(/[,;\n]+/)) {
    // Normalize "p. 2-5" / "pp. 2 - 5" so the prefix attaches to its page token and spaced ranges stay grouped
    const seg = part
      .trim()
      .replace(/\bpp?\.\s+/gi, 'p.')
      .replace(/\s*([-–])\s*/g, '$1');
    if (!seg) continue;
    const directSeg = resolveOne(seg);
    if (directSeg !== null) {
      if (out.size < 12) out.add(directSeg);
      continue;
    }
    for (const tok of seg.split(/\s+/)) {
      addTokenOrRange(tok);
    }
  }
  return Array.from(out).sort((a, b) => a - b);
}

export interface LibraryScopeSelection {
  collections: string[];
  sources: string[];
}

interface LibCollectionOption {
  id: string;
  name: string;
  path: string;
  totalCount: number;
}

interface LibSourceOption {
  id: string;
  slug: string;
  title: string;
}

interface RefItem {
  kind: string;
  id: string;
  target: string;
  label: string;
  subtitle: string;
  badge: string;
}

interface PendingSend {
  chatId: string;
  rawDraft: string;
  content: string;
  stance: string;
  selection?: string;
  prevCount: number;
  sawRunning: boolean;
  stopped?: boolean;
}

interface SlashModeOption {
  key: string;
  command: string;
  label: string;
  hint: string;
  isAction?: boolean;
}

const COMPACT_SLASH_OPT: SlashModeOption = {
  key: 'compact',
  command: '/compact',
  label: 'Compact',
  hint: 'Compact current chat history via OpenCode to free context space.',
  isAction: true,
};

const VIZ_SLASH_OPT: SlashModeOption = {
  key: 'viz',
  command: '/viz',
  label: 'Visualize',
  hint: 'Create or refine an interactive figure from papers, notes, collections, or items.',
  isAction: true,
};

const DEFAULT_MODES: SlashModeOption[] = [
  { key: 'discuss', command: '/discuss', label: 'Discuss', hint: 'Talk through the source or notes together, grounded in citations.' },
  { key: 'brainstorm', command: '/brainstorm', label: 'Brainstorm', hint: 'Offer ideas, angles, and future work grounded in scope.' },
  { key: 'criticize', command: '/criticize', label: 'Criticize', hint: 'Name weak reasoning or weak support and how to fix each.' },
  { key: 'counterfactual', command: '/counterfactual', label: 'Counterfactual', hint: 'Test what the sources would show if a claim were false.' },
  { key: 'devil', command: '/devil', label: "Devil's advocate", hint: 'Argue the opposite position as strongly as the sources allow.' },
];

const COMMAND_ALIASES: Record<string, string> = {
  discuss: 'discuss',
  brainstorm: 'brainstorm',
  criticize: 'criticize',
  criticise: 'criticize',
  counterfactual: 'counterfactual',
  devil: 'devil',
  'devils-advocate': 'devil',
  compact: 'compact',
  viz: 'viz',
};

@Component({
  selector: 'lk-chat-panel',
  standalone: true,
  imports: [ChatVizCardComponent, EvidenceMapComponent, FormsModule, ModelPickerComponent, SafeMarkdownComponent],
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

            @for (pg of sortedContextPages(); track pg) {
              <span class="chip linked-chip page-chip">
                <span class="page-chip-lbl">{{ formatPageChip(pg) }}</span>
                <button
                  type="button"
                  class="linked-chip-x"
                  [disabled]="isRunning() || !chat()"
                  (click)="removeContextPage(pg)"
                  [attr.aria-label]="'Remove ' + formatPageChip(pg)"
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
                      ? 'Dossier highlights & margin notes are loaded in chat — click × to exclude'
                      : 'Your highlights & notes are loaded in chat — click to choose specific annotations or × to exclude'"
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
                  title="Include your highlights & margin notes in chat context"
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
          <div class="options-popover page-ctx-popover" role="dialog" aria-modal="true" aria-label="Page and annotation context" (click)="$event.stopPropagation()">
              <div class="opt-head">
                <span class="opt-title">Page &amp; annotation context</span>
                <button type="button" class="ghost sm" (click)="pageContextMenuOpen.set(false)" aria-label="Close">×</button>
              </div>

              <div class="opt-section">
                <label class="opt-toggle">
                  <input
                    type="checkbox"
                    [checked]="includeCurrentPage()"
                    [disabled]="isRunning()"
                    (change)="includeCurrentPageChange.emit($any($event.target).checked)"
                  />
                  <span class="opt-toggle-body">
                    <span class="opt-toggle-title">
                      {{ totalPages() > 0 ? 'Include current page (' + currentPageLabel() + ')' : 'Include document text' }}
                    </span>
                    <span class="opt-toggle-hint muted">
                      {{ totalPages() > 0 ? 'Automatically loads the full text of the page you are viewing' : 'Loads extracted text of this document into chat' }}
                    </span>
                  </span>
                </label>

                @if (totalPages() > 0) {
                  <div class="page-add-box">
                    <div class="page-add-row">
                      <input
                        type="text"
                        class="page-range-in mono"
                        [ngModel]="pageRangeDraft()"
                        (ngModelChange)="pageRangeDraft.set($event)"
                        (keydown.enter)="$event.preventDefault(); addPagesFromDraft()"
                        name="chatPageRange"
                        [placeholder]="'Pages or ranges (1–' + totalPages() + ', e.g. 2, 5-7)'"
                        [disabled]="isRunning()"
                      />
                      <button
                        type="button"
                        class="sm"
                        [disabled]="isRunning() || !pageRangeDraft().trim()"
                        (click)="addPagesFromDraft()"
                      >
                        Add
                      </button>
                    </div>
                    <div class="page-quick-row">
                      @if (currentPage(); as cp) {
                        <button
                          type="button"
                          class="pill tiny-pill"
                          [disabled]="isRunning() || contextPages().includes(cp)"
                          (click)="pinCurrentPage()"
                        >
                          {{ contextPages().includes(cp) ? '✓ ' + currentPageLabel() + ' pinned' : '+ Pin ' + currentPageLabel() }}
                        </button>
                      }
                      @if (totalPages() <= 12) {
                        <button
                          type="button"
                          class="pill tiny-pill"
                          [disabled]="isRunning()"
                          (click)="addAllPages()"
                        >
                          All {{ totalPages() }} pages
                        </button>
                      }
                      @if (contextPages().length > 0) {
                        <button
                          type="button"
                          class="ghost sm tiny-pill"
                          [disabled]="isRunning()"
                          (click)="clearContextPages()"
                        >
                          Clear pages
                        </button>
                      }
                    </div>
                    @if (sortedContextPages().length > 0) {
                      <div class="page-pinned-chips">
                        @for (pg of sortedContextPages(); track pg) {
                          <span class="chip linked-chip page-chip">
                            <span class="page-chip-lbl">{{ formatPageChip(pg) }}</span>
                            <button
                              type="button"
                              class="linked-chip-x"
                              [disabled]="isRunning()"
                              (click)="removeContextPage(pg)"
                              [attr.aria-label]="'Remove ' + formatPageChip(pg)"
                            >
                              ×
                            </button>
                          </span>
                        }
                      </div>
                    }
                  </div>
                }
              </div>

              <div class="opt-section opt-divider">
                <label class="opt-toggle">
                  <input
                    type="checkbox"
                    [checked]="includeAnnotations()"
                    [disabled]="isRunning()"
                    (change)="onToggleIncludeAnnotations($any($event.target).checked)"
                  />
                  <span class="opt-toggle-body">
                    <span class="opt-toggle-title">Include annotations ({{ annotations().length }})</span>
                    <span class="opt-toggle-hint muted">Automatically on — includes highlights &amp; margin notes in chat context</span>
                  </span>
                </label>

                @if (includeAnnotations() && annotations().length > 0) {
                  <div class="lib-scope-box">
                    <div class="lib-scope-modes" role="group" aria-label="Annotation selection">
                      <button
                        type="button"
                        class="pill tiny-pill"
                        [class.active]="!annotationsRestricted()"
                        [disabled]="isRunning()"
                        (click)="selectAllAnnotations()"
                      >
                        All ({{ annotations().length }})
                      </button>
                      <button
                        type="button"
                        class="pill tiny-pill"
                        [class.active]="annotationsRestricted()"
                        [disabled]="isRunning()"
                        (click)="enableSpecificAnnotations()"
                      >
                        Select specific…
                      </button>
                    </div>

                    @if (annotationsRestricted()) {
                      <div class="ann-pick-list">
                        @for (ann of annotations(); track String(ann['id'])) {
                          <label class="ann-pick-opt">
                            <input
                              type="checkbox"
                              [checked]="isAnnotationSelected(String(ann['id']))"
                              [disabled]="isRunning()"
                              (change)="toggleAnnotationId(String(ann['id']))"
                            />
                            <span [class]="'ann-dot dot-' + String(ann['color'] || 'yellow')"></span>
                            <span class="ann-pick-main">
                              <span class="ann-pick-head">
                                <span class="mono muted">{{ formatAnnotationLoc(ann) }}</span>
                                @if (ann['owner'] === 'agent') {
                                  <span class="ann-ai-tag">AI</span>
                                }
                              </span>
                              <span class="ann-pick-txt">{{ String(ann['text'] || '') }}</span>
                              @if (ann['note']) {
                                <span class="ann-pick-note muted">Note: {{ String(ann['note']) }}</span>
                              }
                            </span>
                          </label>
                        }
                      </div>
                    }
                  </div>
                }
              </div>
            </div>
          }

        <div class="messages" #scrollBox (scroll)="onMessagesScroll()">
        @if (messages().length === 0 && !isRunning() && !streamText()) {
          <div class="chat-empty">
            <p class="muted">{{ emptyHint() || (mode() === 'reader' ? 'Discuss this source. Type / for /brainstorm, /criticize, /counterfactual, or /devil.' : mode() === 'manuscript' ? 'Ask about this manuscript, attached materials, or citations. Type / for discussion modes.' : 'Discuss across your sources. Type / for discussion modes.') }}</p>
          </div>
        }

        @for (m of messages(); track $index) {
          <article class="msg" [class.user]="m['role'] === 'user'" [class.assistant]="m['role'] === 'assistant'" [class.notice]="m['role'] === 'notice'">
            @if (m['role'] === 'user') {
              <div class="user-bubble">
                @if (m['stance'] && m['stance'] !== 'discuss' && m['stance'] !== 'ask') {
                  <span class="stance-tag">/{{ m['stance'] }}</span>
                }
                <div class="user-text">{{ m['content'] }}</div>
              </div>
            } @else if (m['role'] === 'notice') {
              <div class="notice-line muted">{{ m['content'] }}</div>
            } @else {
              <div class="assistant-body prose">
                @if (msgRotationNotice(m); as rotText) {
                  <div class="rotation-notice muted" role="status">{{ rotText }}</div>
                }
                @if (msgBriefFailure(m); as failText) {
                  <div class="brief-warn-banner" role="alert">⚠ {{ failText }}</div>
                }
                @if (msgTools(m).length > 0) {
                  <details class="tool-trace">
                    <summary>Tool calls ({{ msgTools(m).length }})</summary>
                    <ul class="tool-list mono">
                      @for (t of msgTools(m); track $index) {
                        <li>
                          <span class="tool-name">{{ t['tool'] }}</span>
                          @if (t['status'] === 'error') { <span class="tool-err-tag"> (failed)</span> }
                          @if (t['title']) { <span class="muted"> · {{ t['title'] }}</span> }
                          @if (t['brief']) {
                            <details class="brief-preview">
                              <summary>View extracted brief</summary>
                              <div class="brief-preview-body prose">
                                <lk-safe-markdown [markdown]="String(t['brief'])" />
                              </div>
                            </details>
                          }
                        </li>
                      }
                    </ul>
                  </details>
                }
                <lk-safe-markdown [markdown]="String(m['content'] || '')" />
                @let vizSlot = messageVizByIndex()[$index];
                @if (vizSlot && vizSlot.events.length > 0) {
                  @for (ve of vizSlot.events; track ve.proposal_id || (ve.action + ':' + ve.slug)) {
                    <lk-chat-viz-card
                      [event]="ve"
                      [collapsedByDefault]="vizSlot.olderSlugs.has(ve.slug) && ve.action !== 'proposed'"
                      [showInsertInNote]="showInsertVizInNote()"
                      (openViz)="onOpenChatViz($event)"
                      (insertInNote)="insertVizInNote.emit($event)"
                      (linkToChat)="onLinkVizToChat($event)"
                    />
                  }
                }
                @let cited = mode() === 'manuscript' ? [] : citedItems(String(m['content'] || ''));
                @if (mapped() === m) {
                  @defer { <lk-evidence-map [root]="cited[0]" [also]="mappedAlso()" (openRecord)="citeModal.openTarget($event)" (start)="citeModal.openTarget('map:' + $event)" /> }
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
                  @if (mode() === 'synth') {
                    <button type="button" class="ghost sm" (click)="createNote.emit(String(m['content'] || ''))">+ New Note</button>
                    <button type="button" class="ghost sm" (click)="saveSynthesis.emit(String(m['content'] || ''))">Save finding</button>
                  }
                  @if (cited.length > 0) {
                    <button type="button" class="ghost sm" [attr.aria-expanded]="mapped() === m" title="How the records this reply cites rest on each other" (click)="toggleMap(m, cited)">
                      {{ mapped() === m ? 'Hide map' : 'Show as map' }}
                    </button>
                  }
                  @if (m['session_id']) {
                    <button type="button" class="ghost sm" (click)="undoChatSession(m)">Undo changes</button>
                  }
                  <button type="button" class="ghost sm" (click)="copyMessage(String(m['content'] || ''))">Copy</button>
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
              @if (streamTools().length > 0) {
                <details class="tool-trace">
                  <summary>Tool calls ({{ streamTools().length }})</summary>
                  <ul class="tool-list mono">
                    @for (t of streamTools(); track t.part) {
                      <li>
                        <span class="tool-name">{{ t.tool }}</span>
                        <span class="muted"> ({{ t.status }})</span>
                        @if (t.title) { <span class="muted"> · {{ t.title }}</span> }
                      </li>
                    }
                  </ul>
                </details>
              }
              @if (streamText()) {
                <lk-safe-markdown [markdown]="streamText()" />
              }
            </div>
          </article>
        }
        </div>
      </div>

      <div class="composer">
        @if (slashMenuVisible() && filteredSlashModes().length > 0) {
          <div class="slash-menu" role="listbox" aria-label="Discussion modes">
            @for (opt of filteredSlashModes(); track opt.key; let i = $index) {
              <button
                type="button"
                class="slash-opt"
                role="option"
                [class.selected]="i === slashIndex()"
                [class.active-mode]="normalizedStance() === opt.key"
                (mousedown)="$event.preventDefault()"
                (click)="pickSlashMode(opt)"
              >
                <span class="slash-cmd mono">{{ opt.command }}</span>
                <span class="slash-lbl">{{ opt.label }}</span>
                <span class="slash-hint muted">{{ opt.hint }}</span>
              </button>
            }
          </div>
        }

        @if (linkMenuOpen()) {
          <div class="link-popover" role="dialog" aria-modal="true" aria-label="Link workspace items" (click)="$event.stopPropagation()">
            <div class="link-pop-head">
              <input
                type="search"
                [ngModel]="linkQuery()"
                (ngModelChange)="onLinkQueryChange($event)"
                name="chatLinkQ"
                placeholder="Link source, finding, synthesis, review, note, collection…"
                class="link-search"
              />
              <button type="button" class="ghost sm" (click)="linkMenuOpen.set(false)" aria-label="Close">×</button>
            </div>
            <div class="link-kind-row" role="group" aria-label="Filter linkable kind">
              @for (k of linkKinds; track k.key) {
                <button
                  type="button"
                  class="pill tiny-pill"
                  [class.active]="linkKindFilter() === k.key"
                  (click)="setLinkKindFilter(k.key)"
                >
                  {{ k.label }}
                </button>
              }
            </div>
            <div class="link-results">
              @if (linkLoading()) {
                <div class="link-empty muted">Searching…</div>
              } @else if (linkSuggestions().length === 0) {
                <div class="link-empty muted">No matching items.</div>
              } @else {
                @for (item of linkSuggestions(); track item.target) {
                  <button
                    type="button"
                    class="link-opt"
                    [class.selected]="linkedRefs().includes(item.target)"
                    (click)="toggleLinkedRef(item)"
                  >
                    <span class="link-check">{{ linkedRefs().includes(item.target) ? '✓' : '+' }}</span>
                    <span class="link-badge">{{ item.badge }}</span>
                    <span class="link-main">
                      <span class="link-lbl">{{ item.label }}</span>
                      @if (item.subtitle) {
                        <span class="link-sub muted">{{ item.subtitle }}</span>
                      }
                    </span>
                  </button>
                }
              }
            </div>
          </div>
        }

        @if (optionsMenuOpen()) {
          <div class="options-popover" role="dialog" aria-modal="true" aria-label="Chat options" (click)="$event.stopPropagation()">
            <div class="opt-head">
              <span class="opt-title">Chat options</span>
              <button type="button" class="ghost sm" (click)="optionsMenuOpen.set(false)" aria-label="Close">×</button>
            </div>

            @if (mode() === 'reader' || mode() === 'manuscript') {
              <div class="opt-section">
                <label class="opt-toggle">
                  <input
                    type="checkbox"
                    [checked]="searchLibrary()"
                    [disabled]="isRunning()"
                    (change)="onToggleSearchLibrary($any($event.target).checked)"
                  />
                  <span class="opt-toggle-body">
                    <span class="opt-toggle-title">Search library</span>
                    <span class="opt-toggle-hint muted">
                      {{ mode() === 'manuscript' ? 'Cross-check against Research sources (read-only)' : 'Allow searching and citing other sources' }}
                    </span>
                  </span>
                </label>

                @if (searchLibrary()) {
                  <div class="lib-scope-box">
                    <div class="lib-scope-modes" role="group" aria-label="Library search scope">
                      <button
                        type="button"
                        class="pill tiny-pill"
                        [class.active]="!libraryRestricted()"
                        [disabled]="isRunning()"
                        (click)="setLibraryAll()"
                      >
                        All sources
                      </button>
                      <button
                        type="button"
                        class="pill tiny-pill"
                        [class.active]="libraryRestricted()"
                        [disabled]="isRunning()"
                        (click)="enableLibraryRestrict()"
                      >
                        Restrict to…
                      </button>
                    </div>

                    @if (libraryRestricted()) {
                      @if (libScopeLoading()) {
                        <div class="lib-empty muted">Loading collections and sources…</div>
                      } @else {
                        @if (libCollectionOptions().length > 0) {
                          <div class="lib-group">
                            <div class="lib-group-lbl muted">Collections</div>
                            <div class="lib-pills">
                              @for (c of libCollectionOptions(); track c.id) {
                                <button
                                  type="button"
                                  class="pill tiny-pill"
                                  [class.active]="libraryCollections().includes(c.id)"
                                  [disabled]="isRunning()"
                                  (click)="toggleLibraryCollection(c.id)"
                                  [title]="c.path + ' (' + c.totalCount + ')'"
                                >
                                  {{ libraryCollections().includes(c.id) ? '✓ ' : '' }}{{ c.path }}
                                </button>
                              }
                            </div>
                          </div>
                        }

                        <div class="lib-group">
                          <div class="lib-group-lbl muted">Specific sources</div>
                          <input
                            type="search"
                            class="lib-src-search"
                            [ngModel]="libSourceQuery()"
                            (ngModelChange)="libSourceQuery.set($event)"
                            name="libSrcFilter"
                            placeholder="Filter sources by title or slug…"
                          />
                          <div class="lib-src-list">
                            @if (filteredLibSources().length === 0) {
                              <div class="lib-empty muted">No matching sources.</div>
                            } @else {
                              @for (s of filteredLibSources(); track s.id) {
                                <button
                                  type="button"
                                  class="lib-src-opt"
                                  [class.selected]="librarySources().includes(s.id)"
                                  [disabled]="isRunning()"
                                  (click)="toggleLibrarySource(s.id)"
                                >
                                  <span class="link-check">{{ librarySources().includes(s.id) ? '✓' : '+' }}</span>
                                  <span class="lib-src-main">
                                    <span class="link-lbl">{{ s.title }}</span>
                                    <span class="link-sub muted">{{ s.slug }}</span>
                                  </span>
                                </button>
                              }
                            }
                          </div>
                        </div>
                      }
                    }
                  </div>
                }
              </div>

              <div class="opt-section opt-divider">
                <label class="opt-toggle">
                  <input
                    type="checkbox"
                    [checked]="fullSource()"
                    [disabled]="isRunning()"
                    (change)="fullSourceChange.emit($any($event.target).checked)"
                  />
                  <span class="opt-toggle-body">
                    <span class="opt-toggle-title">Full source brief</span>
                    <span class="opt-toggle-hint muted">Pre-summarize full document text with {{ secondaryBriefModelLabel() }} (configurable in Model &amp; thinking; slower per turn)</span>
                  </span>
                </label>

                <label class="opt-toggle">
                  <input
                    type="checkbox"
                    [checked]="propose()"
                    [disabled]="isRunning()"
                    (change)="onTogglePropose($any($event.target).checked)"
                  />
                  <span class="opt-toggle-body">
                    <span class="opt-toggle-title">{{ mode() === 'manuscript' ? 'Allow annotations & review notes' : 'Allow proposals' }}</span>
                    <span class="opt-toggle-hint muted">
                      {{ mode() === 'manuscript'
                        ? 'Insert AI-owned highlights, margin notes & review note suggestions on this manuscript and its attachments'
                        : 'Record quotes, findings, models, highlights/annotations & AI research notes' }}
                    </span>
                  </span>
                </label>
              </div>
            } @else {
              <div class="opt-section">
                <label class="opt-toggle">
                  <input
                    type="checkbox"
                    [checked]="propose()"
                    [disabled]="isRunning()"
                    (change)="onTogglePropose($any($event.target).checked)"
                  />
                  <span class="opt-toggle-body">
                    <span class="opt-toggle-title">Allow proposals</span>
                    <span class="opt-toggle-hint muted">Record synthesis, model, RQ, highlight annotation &amp; AI research note proposals</span>
                  </span>
                </label>
              </div>
            }

          </div>
        }

        @if (contextMenuOpen() && contextUsage(); as cu) {
          <div class="context-popover" role="dialog" aria-modal="true" aria-label="Chat context size" (click)="$event.stopPropagation()">
            <div class="opt-head">
              <span class="opt-title">Context size</span>
              <button type="button" class="ghost sm" (click)="contextMenuOpen.set(false)" aria-label="Close">×</button>
            </div>
            <div class="ctx-stats">
              <div class="ctx-row">
                <span class="muted">Current occupancy</span>
                <span class="mono">{{ cu.estimated ? '~' : '' }}{{ formatTokens(cu.tokens) }}@if (cu.limit) { / {{ formatTokens(cu.limit) }} ({{ cu.pct }}%)}</span>
              </div>
              @if (cu.limit) {
                <meter class="ctx-meter" [value]="cu.tokens" [max]="cu.limit" [low]="cu.limit * 0.75" [high]="cu.limit * 0.9" [optimum]="0"></meter>
              }
              @if (!cu.estimated && (cu.input > 0 || cu.output > 0)) {
                <div class="ctx-row muted">
                  <span>Prompt (cached) / output</span>
                  <span class="mono">{{ formatTokens(cu.input) }} ({{ formatTokens(cu.cacheRead) }}) / {{ formatTokens(cu.output) }}</span>
                </div>
              }
              <div class="ctx-row muted">
                <span>Source</span>
                <span>{{ cu.tokens === 0 ? 'Empty chat' : (cu.estimated ? 'Estimated (~chars/4)' : 'Provider token count') }}</span>
              </div>
              @if (cu.hasBrief) {
                <div class="ctx-row muted">
                  <span>Full-source brief</span>
                  <span>Preserved across turns</span>
                </div>
              }
              @if (cu.compactedAt) {
                <div class="ctx-row muted">
                  <span>Last compacted</span>
                  <span>via OpenCode</span>
                </div>
              }
              @if (cu.rotated && cu.totalMessages > 0) {
                <div class="ctx-row muted">
                  <span>Session carryover</span>
                  <span>{{ cu.carriedMessages }} / {{ cu.totalMessages }} messages</span>
                </div>
              }
            </div>
            <div class="ctx-actions opt-divider">
              <button
                type="button"
                class="sm ctx-compact-btn"
                [disabled]="!canCompact()"
                (click)="compactChat()"
                [title]="canCompact() ? 'Summarize older turns via OpenCode to free context space' : 'Send at least one message first to compact this chat session'"
              >
                {{ compacting() ? 'Compacting…' : 'Compact history' }}
              </button>
              <span class="muted ctx-compact-hint">Uses OpenCode compaction (or type <code class="mono">/compact</code>).</span>
            </div>
          </div>
        }

        @if (modelMenuOpen()) {
          <div class="model-popover" role="dialog" aria-modal="true" aria-label="Model & thinking" (click)="$event.stopPropagation()">
            <div class="opt-head">
              <span class="opt-title">Model &amp; thinking</span>
              <button type="button" class="ghost sm" (click)="modelMenuOpen.set(false)" aria-label="Close">×</button>
            </div>

            <div class="opt-section">
              <label class="opt-field">
                <span class="opt-lbl">Primary LLM</span>
                <lk-model-picker [model]="selectedModel()" ariaLabel="Primary LLM" [disabled]="isRunning()" [syncRev]="syncRev()" (modelChange)="onModelSelected($event)" />
              </label>
              @if (effectiveModelUnavailable()) {
                <div class="opt-warn"><span class="unavailable-badge">(unavailable)</span> Selected model is not currently available in OpenCode.</div>
              }
              @if (isDocChat()) {
                <label class="opt-field">
                  <span class="opt-lbl">Secondary LLM (full-source brief)</span>
                  <lk-model-picker
                    [model]="smallModel()"
                    [placeholder]="smallModelPlaceholder()"
                    ariaLabel="Secondary LLM (full-source brief)"
                    [disabled]="isRunning()"
                    [syncRev]="syncRev()"
                    (modelChange)="onSmallModelSelected($event)"
                  />
                </label>
                <div class="opt-context-hint muted opt-sec-meta">
                  @if (smallModel().trim()) {
                    <span>Override for this chat.</span>
                    <button type="button" class="link-btn" [disabled]="isRunning()" (click)="onSmallModelSelected('')">Reset to default</button>
                  } @else if (workspaceSmallModel()) {
                    <span>Using workspace Secondary LLM ({{ shortModel(workspaceSmallModel()) }}).</span>
                    @if (effectiveModelId() && effectiveModelId() !== workspaceSmallModel()) {
                      <button type="button" class="link-btn" [disabled]="isRunning()" (click)="onSmallModelSelected(effectiveModelId())">Use chat model</button>
                    }
                  } @else if (!fullSource()) {
                    <span>Used when Full source brief is enabled in Options.</span>
                  }
                </div>
                @if (!fullSource() && (smallModel().trim() || workspaceSmallModel())) {
                  <div class="opt-context-hint muted">Used when Full source brief is enabled in Options.</div>
                }
                @if (effectiveSmallModelUnavailable()) {
                  <div class="opt-warn"><span class="unavailable-badge">(unavailable)</span> Secondary model is not currently available in OpenCode.</div>
                }
              }
              @if (availableVariants().length > 0) {
                <label class="opt-field">
                  <span class="opt-lbl">Thinking</span>
                  <select
                    #thinkingSelect
                    class="thinking-select"
                    [disabled]="isRunning()"
                    aria-label="Thinking effort"
                    (change)="onThinkingChange($event)"
                  >
                    <option value="" [selected]="effectiveThinkingValue() === ''">Auto</option>
                    @for (v of availableVariants(); track v) {
                      <option [value]="v" [selected]="effectiveThinkingValue() === v">{{ formatVariant(v) }}</option>
                    }
                  </select>
                </label>
              }
              @if (messages().length > 0) {
                <div class="opt-context-hint muted">Resetting thinking effort to Auto starts a fresh session while keeping recent chat context.</div>
              }
            </div>
          </div>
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
                    @if (q.stance && q.stance !== 'discuss' && q.stance !== 'ask') {
                      <span class="stance-tag queue-stance">/{{ q.stance }}</span>
                    }
                    <span>{{ q.content }}</span>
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
                    ? 'AI annotations enabled — agent can add highlights & margin notes. Click to view options or × to disable.'
                    : 'Proposals enabled — agent can propose grounded findings, highlights, and AI notes. Click to view options or × to disable.'"
                >
                  {{ mode() === 'manuscript' ? 'Annotations on' : 'Propose on' }}
                </button>
                <button
                  type="button"
                  class="active-opt-x"
                  [disabled]="isRunning() || !chat()"
                  (click)="onTogglePropose(false)"
                  [attr.aria-label]="mode() === 'manuscript' ? 'Disable AI annotations' : 'Disable proposals'"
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
              title="Discussion mode (or type / in chat)"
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
                  ? 'Chat options (library search, full source brief, annotations)'
                  : 'Chat options (library search, full source brief, proposals)'"
            >
              <span>Options</span>
              @if (activeOptionsCount() > 0) {
                <span class="opt-count-badge">{{ activeOptionsCount() }}</span>
              }
              <span class="caret">▾</span>
            </button>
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
    .chat-empty {
      margin: auto;
      text-align: center;
      max-width: 360px;
      padding: 1.5rem 1rem;
    }
    .msg.user { display: flex; justify-content: flex-end; }
    .user-bubble {
      max-width: 82%;
      padding: 0.55rem 0.85rem;
      border-radius: 12px 12px 3px 12px;
      background: var(--accent-soft);
      color: var(--text);
      border: 1px solid var(--border);
      white-space: pre-wrap;
      word-break: break-word;
    }
    .stance-tag {
      display: inline-block;
      font-family: var(--font-mono);
      font-size: 0.72rem;
      font-weight: 600;
      color: var(--accent);
      margin-bottom: 0.2rem;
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
    .tool-trace {
      font-family: var(--font-ui);
      font-size: 0.8rem;
      margin-bottom: 0.5rem;
      padding: 0.3rem 0.6rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface-2);
    }
    .tool-trace summary {
      cursor: pointer;
      color: var(--muted);
      font-weight: 550;
      user-select: none;
    }
    .tool-list {
      margin: 0.35rem 0 0.1rem;
      padding-left: 1.1rem;
      font-size: 0.76rem;
    }
    .tool-name { font-weight: 600; color: var(--text); }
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
      gap: 2px;
      max-height: 240px;
      overflow-y: auto;
    }
    .slash-opt {
      display: grid;
      grid-template-columns: auto auto minmax(0, 1fr);
      align-items: baseline;
      gap: 0.5rem;
      width: 100%;
      min-height: 30px;
      padding: 0.35rem 0.55rem;
      border: 0;
      border-radius: var(--radius-sm);
      background: transparent;
      text-align: left;
      font-size: 0.82rem;
    }
    .slash-opt:hover, .slash-opt.selected { background: var(--accent-soft); }
    .slash-opt.active-mode .slash-cmd { text-decoration: underline; }
    .slash-cmd { font-weight: 650; color: var(--accent); font-size: 0.8rem; }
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
      max-width: 210px;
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
    .options-popover, .model-popover {
      position: absolute;
      left: 0.75rem;
      right: 0.75rem;
      bottom: calc(100% + 4px);
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      box-shadow: var(--shadow-md);
      padding: 0.55rem 0.65rem;
      z-index: 46;
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
      max-height: 410px;
      overflow-y: auto;
    }
    .opt-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.35rem;
    }
    .opt-title { font-size: 0.8rem; font-weight: 640; color: var(--text); }
    .opt-section { display: flex; flex-direction: column; gap: 0.4rem; }
    .opt-divider { padding-top: 0.45rem; border-top: 1px solid var(--border); }
    .opt-field {
      display: grid;
      grid-template-columns: 68px minmax(0, 1fr);
      align-items: center;
      gap: 0.45rem;
      font-size: 0.8rem;
    }
    .opt-lbl { color: var(--muted); font-weight: 540; }
    .opt-warn { font-size: 0.75rem; color: var(--warn-fg); }
    .opt-context-hint { font-size: 0.72rem; line-height: 1.35; }
    .unavailable-badge {
      display: inline-block;
      padding: 0.03rem 0.32rem;
      border-radius: 4px;
      background: var(--warn-bg);
      color: var(--warn-fg);
      font-weight: 600;
      margin-right: 0.2rem;
    }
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
    .opt-toggle {
      display: flex;
      align-items: flex-start;
      gap: 0.45rem;
      cursor: pointer;
      font-size: 0.8rem;
    }
    .opt-toggle input[type="checkbox"] { margin-top: 0.16rem; }
    .opt-toggle-body { display: flex; flex-direction: column; min-width: 0; }
    .opt-toggle-title { font-weight: 560; color: var(--text); }
    .opt-toggle-hint { font-size: 0.73rem; }
    .lib-scope-box {
      margin-left: 1.35rem;
      padding: 0.45rem 0.5rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface-2);
      display: flex;
      flex-direction: column;
      gap: 0.45rem;
    }
    .lib-scope-modes { display: flex; gap: 0.3rem; flex-wrap: wrap; }
    .lib-group { display: flex; flex-direction: column; gap: 0.25rem; }
    .lib-group-lbl { font-size: 0.72rem; font-weight: 600; text-transform: uppercase; letter-spacing: 0.02em; }
    .lib-pills { display: flex; flex-wrap: wrap; gap: 0.25rem; max-height: 92px; overflow-y: auto; }
    .lib-src-search { min-height: 27px; font-size: 0.78rem; background: var(--surface); }
    .lib-src-list {
      display: flex;
      flex-direction: column;
      gap: 2px;
      max-height: 120px;
      overflow-y: auto;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      padding: 2px;
    }
    .lib-src-opt {
      display: grid;
      grid-template-columns: 16px minmax(0, 1fr);
      align-items: baseline;
      gap: 0.35rem;
      width: 100%;
      min-height: 26px;
      padding: 0.2rem 0.35rem;
      border: 0;
      border-radius: var(--radius-sm);
      background: transparent;
      text-align: left;
      font-size: 0.77rem;
    }
    .lib-src-opt:hover { background: var(--hover); }
    .lib-src-opt.selected { background: var(--accent-soft); }
    .lib-src-main { display: flex; flex-direction: column; min-width: 0; }
    .lib-empty { font-size: 0.76rem; padding: 0.35rem; text-align: center; }
    .thinking-select {
      min-height: 30px;
      width: 100%;
      font-size: 0.8rem;
      padding: 0 0.45rem;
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
    .link-popover {
      position: absolute;
      left: 0.75rem;
      right: 0.75rem;
      bottom: calc(100% + 4px);
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      box-shadow: var(--shadow-md);
      padding: 0.5rem;
      z-index: 45;
      display: flex;
      flex-direction: column;
      gap: 0.4rem;
      max-height: 320px;
    }
    .link-pop-head { display: flex; align-items: center; gap: 0.35rem; }
    .link-search { flex: 1 1 auto; min-height: 29px; font-size: 0.82rem; }
    .link-kind-row { display: flex; flex-wrap: wrap; gap: 0.25rem; }
    .tiny-pill { font-size: 0.72rem; padding: 0.12rem 0.45rem; min-height: 22px; }
    .link-results {
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 2px;
      max-height: 210px;
    }
    .link-empty { padding: 0.75rem; text-align: center; font-size: 0.8rem; }
    .link-opt {
      display: grid;
      grid-template-columns: 16px auto minmax(0, 1fr);
      align-items: baseline;
      gap: 0.45rem;
      width: 100%;
      min-height: 30px;
      padding: 0.32rem 0.45rem;
      border: 0;
      border-radius: var(--radius-sm);
      background: transparent;
      text-align: left;
      font-size: 0.8rem;
    }
    .link-opt:hover { background: var(--hover); }
    .link-opt.selected { background: var(--accent-soft); }
    .link-check { font-weight: 700; color: var(--accent); text-align: center; }
    .link-badge {
      font-size: 0.68rem;
      font-weight: 650;
      text-transform: uppercase;
      letter-spacing: 0.02em;
      padding: 0.05rem 0.35rem;
      border-radius: 4px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      color: var(--muted);
    }
    .link-main { display: flex; flex-direction: column; min-width: 0; }
    .link-lbl { font-weight: 540; color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .link-sub { font-size: 0.72rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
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
    .tool-err-tag { color: var(--danger-fg); font-weight: 600; }
    .brief-preview { margin-top: 0.25rem; font-family: inherit; }
    .brief-preview > summary { cursor: pointer; font-size: 0.74rem; color: var(--accent); }
    .brief-preview-body {
      margin-top: 0.3rem;
      padding: 0.45rem 0.6rem;
      border-radius: var(--radius-sm);
      background: var(--surface-2);
      border: 1px solid var(--border);
      max-height: 240px;
      overflow-y: auto;
      font-size: 0.78rem;
    }
    .ctx-trigger { font-size: 0.72rem; padding: 0.15rem 0.45rem; color: var(--muted); }
    .ctx-trigger.ctx-warn { color: var(--warn-fg, #b45309); border-color: var(--warn-border, rgba(217, 119, 6, 0.45)); }
    .ctx-trigger.ctx-danger { color: var(--danger-fg); border-color: var(--danger-fg); background: var(--danger-bg); }
    .context-popover {
      position: absolute;
      right: 0.75rem;
      bottom: calc(100% + 4px);
      width: min(300px, calc(100% - 1.5rem));
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      box-shadow: var(--shadow-md);
      padding: 0.6rem 0.7rem;
      z-index: 45;
      display: flex;
      flex-direction: column;
      gap: 0.45rem;
    }
    .ctx-stats { display: flex; flex-direction: column; gap: 0.32rem; font-size: 0.76rem; }
    .ctx-row { display: flex; justify-content: space-between; align-items: baseline; gap: 0.5rem; }
    .ctx-meter { width: 100%; height: 8px; }
    .ctx-actions { display: flex; flex-direction: column; gap: 0.3rem; }
    .ctx-compact-btn { width: 100%; }
    .ctx-compact-hint { font-size: 0.71rem; line-height: 1.3; }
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
    .page-ctx-popover {
      top: 4px;
      bottom: auto;
      max-height: min(410px, calc(100% - 8px));
    }
    .page-chip { max-width: 150px; }
    .page-chip-lbl { font-size: 0.75rem; font-weight: 550; white-space: nowrap; }
    .ann-ctx-chip { background: var(--surface); color: var(--text); border-color: var(--border-strong); }
    .page-add-box { display: flex; flex-direction: column; gap: 0.35rem; margin-left: 1.35rem; }
    .page-add-row { display: flex; gap: 0.35rem; align-items: center; }
    .page-range-in { flex: 1 1 auto; min-height: 28px; font-size: 0.78rem; }
    .page-quick-row { display: flex; flex-wrap: wrap; gap: 0.25rem; }
    .page-pinned-chips { display: flex; flex-wrap: wrap; gap: 0.25rem; }
    .ann-pick-list {
      display: flex;
      flex-direction: column;
      gap: 3px;
      max-height: 160px;
      overflow-y: auto;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      padding: 4px;
    }
    .ann-pick-opt {
      display: grid;
      grid-template-columns: 16px 8px minmax(0, 1fr);
      align-items: start;
      gap: 0.35rem;
      padding: 0.22rem 0.3rem;
      border-radius: var(--radius-sm);
      cursor: pointer;
      font-size: 0.76rem;
    }
    .ann-pick-opt:hover { background: var(--hover); }
    .ann-pick-opt input[type="checkbox"] { margin-top: 0.14rem; }
    .ann-dot { width: 8px; height: 8px; border-radius: 50%; margin-top: 0.32rem; }
    .ann-dot.dot-yellow { background: #eab308; }
    .ann-dot.dot-green { background: #22c55e; }
    .ann-dot.dot-red { background: #ef4444; }
    .ann-dot.dot-blue { background: #3b82f6; }
    .ann-pick-main { display: flex; flex-direction: column; min-width: 0; gap: 1px; }
    .ann-pick-head { display: flex; align-items: center; gap: 0.3rem; font-size: 0.7rem; }
    .ann-ai-tag { padding: 0 0.25rem; border-radius: 3px; background: var(--ai-bg); color: var(--ai-fg); font-size: 0.65rem; font-weight: 650; }
    .ann-pick-txt { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text); }
    .ann-pick-note { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 0.71rem; }
  `],
})
export class ChatPanelComponent implements OnDestroy {
  private readonly api = inject(ApiService);
  readonly citeModal = inject(CiteModalService);
  private readonly events = inject(EventsService);
  private readonly ws = inject(WorkspaceStateService);
  private readonly toast = inject(ToastService);
  readonly String = String;

  readonly chat = input<Record<string, unknown> | null>(null);
  readonly mode = input<'reader' | 'synth' | 'manuscript'>('synth');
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
  readonly saveSynthesis = output<string>();
  readonly openViz = output<string>();
  readonly insertVizInNote = output<string>();
  readonly showInsertVizInNote = input<boolean>(false);

  readonly scrollBox = viewChild<ElementRef<HTMLElement>>('scrollBox');
  readonly draftInput = viewChild<ElementRef<HTMLTextAreaElement>>('draftInput');
  readonly thinkingSelect = viewChild<ElementRef<HTMLSelectElement>>('thinkingSelect');

  readonly draft = signal('');
  readonly sendError = computed<string>(() => {
    const cid = this.chatId();
    return cid ? (this.ws.chatErrors()[cid] ?? '') : '';
  });
  readonly citedItems = citedItems;
  /** The reply whose citations are drawn as a map. */
  readonly mapped = signal<Record<string, unknown> | null>(null);
  readonly mappedAlso = signal<string[]>([]);
  readonly slashButtonOpen = signal(false);
  readonly slashIndex = signal(0);
  readonly linkMenuOpen = signal(false);
  readonly optionsMenuOpen = signal(false);
  readonly modelMenuOpen = signal(false);
  readonly contextMenuOpen = signal(false);
  readonly pageContextMenuOpen = signal(false);
  readonly pageRangeDraft = signal('');
  readonly annPickerOpen = signal(false);
  private readonly compactingChatIds = signal<Set<string>>(new Set());
  readonly compacting = computed<boolean>(() => {
    const cid = this.chatId();
    return Boolean(cid && this.compactingChatIds().has(cid));
  });
  readonly restrictPickerOpen = signal(false);
  readonly libScopeLoading = signal(false);
  readonly libCollectionOptions = signal<LibCollectionOption[]>([]);
  readonly libSourceOptions = signal<LibSourceOption[]>([]);
  readonly libSourceQuery = signal('');
  private libOptionsLoaded = false;
  private libOptionsInFlight = false;
  private libOptionsFailed = false;
  readonly linkQuery = signal('');
  readonly linkKindFilter = signal('');
  readonly linkSuggestions = signal<RefItem[]>([]);
  readonly linkLoading = signal(false);
  private readonly labelCache = signal<Record<string, string>>({});
  private readonly syncedChatOverride = signal<Record<string, unknown> | null>(null);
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

  readonly chatId = computed<string>(() => String(this.chat()?.['id'] ?? ''));

  readonly effectiveChat = computed<Record<string, unknown> | null>(() => {
    const base = this.chat();
    const cid = String(base?.['id'] ?? '');
    const ov = this.syncedChatOverride();
    if (!base || !ov || String(ov['id'] ?? '') !== cid) return base;
    const baseMsgs = (base['messages'] as Record<string, unknown>[] | undefined) ?? [];
    const ovMsgs = (ov['messages'] as Record<string, unknown>[] | undefined) ?? [];
    if (ovMsgs.length > baseMsgs.length) return ov;
    if (Boolean(base['running']) && !Boolean(ov['running']) && ovMsgs.length >= baseMsgs.length) return ov;
    if (String(ov['updated_at'] ?? '') > String(base['updated_at'] ?? '')) return ov;
    return base;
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
    return cid ? this.ws.activeChatStream(cid) : null;
  });

  readonly isRunning = computed<boolean>(() => {
    if (this.sending() || this.compacting()) return true;
    const ch = this.effectiveChat();
    if (ch && Boolean(ch['running'])) return true;
    const cid = this.chatId();
    if (cid && this.ws.activeChatIds().includes(cid)) return true;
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
    if (this.mode() === 'manuscript') {
      return msgs.map(() => ({ events: [], olderSlugs: new Set<string>() }));
    }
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
    const base = !keys.length
      ? DEFAULT_MODES
      : keys.map((k) => ({
          key: k === 'ask' ? 'discuss' : k,
          command: map[k]?.command || `/${k === 'ask' ? 'discuss' : k}`,
          label: map[k]?.label || k,
          hint: map[k]?.hint || '',
        }));
    return this.mode() === 'manuscript'
      ? [...base, COMPACT_SLASH_OPT]
      : [...base, VIZ_SLASH_OPT, COMPACT_SLASH_OPT];
  });

  readonly activeModeLabel = computed(() => {
    const cur = this.normalizedStance();
    const found = this.slashModes().find((m) => m.key === cur);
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
        opt.key.includes(q) ||
        opt.command.slice(1).includes(q) ||
        opt.label.toLowerCase().includes(q) ||
        (q.startsWith('critici') && opt.key === 'criticize'),
    );
  });

  readonly showLinkButton = computed(() => this.mode() === 'synth' || this.searchLibrary());

  readonly visibleLinkedRefs = computed<string[]>(() => {
    if (this.showLinkButton()) return this.linkedRefs();
    if (this.mode() === 'reader') return this.linkedRefs().filter((r) => /^viz:/i.test(r));
    return [];
  });

  readonly libraryRestricted = computed<boolean>(
    () => this.restrictPickerOpen() || this.libraryCollections().length > 0 || this.librarySources().length > 0,
  );

  readonly filteredLibSources = computed<LibSourceOption[]>(() => {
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
    const saved = (ch['context_usage'] as Record<string, unknown> | null | undefined) ?? null;
    const savedTokens = Number(saved?.['tokens'] ?? 0);
    let tokens = 0;
    let estimated = false;
    if (liveU && liveU.tokens > 0) {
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
    const pct = limit ? Math.min(100, Math.round((tokens / limit) * 100)) : null;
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
      input: liveU ? Number(liveU.input ?? 0) : Number(saved?.['input'] ?? 0),
      output: liveU ? Number(liveU.output ?? 0) : Number(saved?.['output'] ?? 0),
      cacheRead: liveU ? Number(liveU.cache_read ?? 0) : Number(saved?.['cache_read'] ?? 0),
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
    if (this.mode() === 'manuscript') {
      return 'Ask about this manuscript, attached interviews, or citations… (type / for modes, Enter to send)';
    }
    return this.mode() === 'reader'
      ? 'Discuss this source… (type / for modes, Enter to send)'
      : 'Discuss across your sources… (type / for modes, Enter to send)';
  });

  constructor() {
    afterRenderEffect(() => {
      const el = this.thinkingSelect()?.nativeElement;
      const val = this.effectiveThinkingValue();
      this.modelMenuOpen();
      this.syncRev();
      this.availableVariants();
      if (el && el.value !== val) {
        el.value = val;
      }
    });

    effect(() => {
      const cid = this.chatId();
      if (cid !== this.lastChatId) {
        this.lastChatId = cid;
        this.stickToBottom = true;
        this.syncedChatOverride.set(null);
        this.stopReconcilePoll();
        untracked(() => {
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
      const cid = String(base?.['id'] ?? '');
      const ov = untracked(() => this.syncedChatOverride());
      if (ov && String(ov['id'] ?? '') === cid) {
        const baseMsgs = (base?.['messages'] as Record<string, unknown>[] | undefined) ?? [];
        const ovMsgs = (ov['messages'] as Record<string, unknown>[] | undefined) ?? [];
        if (baseMsgs.length >= ovMsgs.length && !Boolean(base?.['running'])) {
          this.syncedChatOverride.set(null);
        }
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

  private stopReconcilePoll(): void {
    if (this.reconcilePollTimer) {
      clearTimeout(this.reconcilePollTimer);
      this.reconcilePollTimer = null;
    }
  }

  private scheduleReconcilePoll(chatId: string): void {
    this.stopReconcilePoll();
    this.reconcilePollTimer = setTimeout(() => {
      this.reconcilePollTimer = null;
      if (this.chatId() !== chatId || this.sending()) return;
      void this.reconcileChatFromServer(chatId);
    }, 3000);
  }

  private async reconcileChatFromServer(chatId: string): Promise<void> {
    const seq = ++this.reconcileSeq;
    try {
      const ch = this.chat();
      const query: { kind?: string; source_id?: string } = {};
      if (ch?.['kind']) query.kind = String(ch['kind']);
      if (ch?.['source_id']) query.source_id = String(ch['source_id']);
      const res = await this.api.client.GET('/api/chats', { params: { query } });
      if (seq !== this.reconcileSeq || this.chatId() !== chatId || res.error || !res.data) return;
      const found = (res.data as Record<string, unknown>[]).find((c) => String(c['id'] ?? '') === chatId);
      if (!found) return;
      this.syncedChatOverride.set(found);
      this.chatUpdated.emit(found);
      if (Boolean(found['running']) && !this.sending()) {
        this.scheduleReconcilePoll(chatId);
      } else {
        this.stopReconcilePoll();
      }
    } catch {
      // Ignore transient network errors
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
    if (cid && !this.sending()) {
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

  async undoChatSession(msgOrSessionId: Record<string, unknown> | string): Promise<void> {
    const isObj = typeof msgOrSessionId === 'object' && msgOrSessionId !== null;
    const sid = (isObj ? String(msgOrSessionId['session_id'] ?? '') : String(msgOrSessionId ?? '')).trim();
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
      if (undone) this.toast.show('Chat changes undone', 'success');
      else this.toast.show('Nothing was undone: no recorded changes for this turn', 'info');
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
    if (this.linkMenuOpen()) this.linkMenuOpen.set(false);
    if (this.optionsMenuOpen()) this.optionsMenuOpen.set(false);
    if (this.modelMenuOpen()) this.modelMenuOpen.set(false);
    if (this.contextMenuOpen()) this.contextMenuOpen.set(false);
    if (this.pageContextMenuOpen()) this.pageContextMenuOpen.set(false);
    if (this.slashButtonOpen()) this.slashButtonOpen.set(false);
  }

  @HostListener('document:keydown.escape', ['$event'])
  onDocEscape(ev: Event): void {
    let closed = false;
    if (this.linkMenuOpen()) {
      this.linkMenuOpen.set(false);
      closed = true;
    }
    if (this.optionsMenuOpen()) {
      this.optionsMenuOpen.set(false);
      closed = true;
    }
    if (this.modelMenuOpen()) {
      this.modelMenuOpen.set(false);
      closed = true;
    }
    if (this.contextMenuOpen()) {
      this.contextMenuOpen.set(false);
      closed = true;
    }
    if (this.pageContextMenuOpen()) {
      this.pageContextMenuOpen.set(false);
      closed = true;
    }
    if (this.slashButtonOpen()) {
      this.slashButtonOpen.set(false);
      closed = true;
    }
    if (closed) {
      ev.stopPropagation();
    }
  }

  toggleOptionsMenu(ev: Event): void {
    ev.stopPropagation();
    const opening = !this.optionsMenuOpen();
    this.optionsMenuOpen.set(opening);
    if (opening) {
      this.linkMenuOpen.set(false);
      this.modelMenuOpen.set(false);
      this.contextMenuOpen.set(false);
      this.pageContextMenuOpen.set(false);
      this.slashButtonOpen.set(false);
      if ((this.mode() === 'reader' || this.mode() === 'manuscript') && this.searchLibrary() && !this.libOptionsLoaded) {
        this.libOptionsFailed = false;
        void this.loadLibraryScopeOptions();
      }
    }
  }

  toggleModelMenu(ev: Event): void {
    ev.stopPropagation();
    const opening = !this.modelMenuOpen();
    this.modelMenuOpen.set(opening);
    if (opening) {
      this.linkMenuOpen.set(false);
      this.optionsMenuOpen.set(false);
      this.contextMenuOpen.set(false);
      this.pageContextMenuOpen.set(false);
      this.slashButtonOpen.set(false);
    }
  }

  toggleContextMenu(ev: Event): void {
    ev.stopPropagation();
    const opening = !this.contextMenuOpen();
    this.contextMenuOpen.set(opening);
    if (opening) {
      this.linkMenuOpen.set(false);
      this.optionsMenuOpen.set(false);
      this.modelMenuOpen.set(false);
      this.pageContextMenuOpen.set(false);
      this.slashButtonOpen.set(false);
    }
  }

  togglePageContextMenu(ev: Event): void {
    ev.stopPropagation();
    const opening = !this.pageContextMenuOpen();
    this.pageContextMenuOpen.set(opening);
    if (opening) {
      this.linkMenuOpen.set(false);
      this.optionsMenuOpen.set(false);
      this.modelMenuOpen.set(false);
      this.contextMenuOpen.set(false);
      this.slashButtonOpen.set(false);
    }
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
    return sec || 'Highlight';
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
    this.contextPagesChange.emit(this.sortedContextPages().filter((p) => p !== pg));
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
    if (!cid || this.compactingChatIds().has(cid)) return;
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
        this.syncedChatOverride.set(updated);
      }
      this.chatUpdated.emit(updated);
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
    if (!v) return 'Auto';
    return v.charAt(0).toUpperCase() + v.slice(1);
  }

  linkedLabel(ref: string): string {
    return this.labelCache()[ref] || ref;
  }

  toggleLinkMenu(ev: Event): void {
    ev.stopPropagation();
    const opening = !this.linkMenuOpen();
    this.linkMenuOpen.set(opening);
    if (opening) {
      this.slashButtonOpen.set(false);
      this.optionsMenuOpen.set(false);
      this.modelMenuOpen.set(false);
      this.contextMenuOpen.set(false);
      this.pageContextMenuOpen.set(false);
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
      const res = await this.api.client.GET('/api/references/suggest', {
        params: {
          query: {
            q: this.linkQuery().trim(),
            kind: this.linkKindFilter() || undefined,
            limit: 25,
          },
        },
      });
      if (seq !== this.linkReqSeq) return;
      if (res.data) {
        const items = ((res.data as Record<string, unknown>)['items'] as RefItem[] | undefined) ?? [];
        this.linkSuggestions.set(items);
        this.labelCache.update((m) => {
          const next = { ...m };
          for (const it of items) {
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

  toggleLinkedRef(item: RefItem): void {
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

  msgTools(m: Record<string, unknown>): Record<string, unknown>[] {
    return (m['tools'] as Record<string, unknown>[] | undefined) ?? [];
  }

  private extractMsgVizEvents(m: Record<string, unknown>): ChatVizEvent[] {
    const out: ChatVizEvent[] = [];
    const seenSlugs = new Set<string>();
    const raw = m['viz_events'];
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const slug = String(rec['slug'] ?? '').trim();
        if (!slug) continue;
        const actRaw = String(rec['action'] ?? 'updated');
        const action: ChatVizEvent['action'] =
          actRaw === 'created' || actRaw === 'updated' || actRaw === 'proposed' ? actRaw : 'updated';
        seenSlugs.add(slug);
        out.push({
          slug,
          title: rec['title'] ? String(rec['title']) : undefined,
          owner: rec['owner'] ? String(rec['owner']) : undefined,
          action,
          proposal_id: rec['proposal_id'] ? String(rec['proposal_id']) : undefined,
          summary: rec['summary'] ? String(rec['summary']) : undefined,
        });
      }
    }
    const text = String(m['content'] ?? '');
    const re = /\[\[\s*viz:([a-z0-9][a-z0-9_-]*)\s*(?:\|[^\]]*)?\]\]/gi;
    let match: RegExpExecArray | null;
    while ((match = re.exec(text)) !== null) {
      const slug = match[1].trim();
      if (slug && !seenSlugs.has(slug)) {
        seenSlugs.add(slug);
        out.push({ slug, action: 'referenced' });
      }
    }
    return out;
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
    const rot = m['session_rotated'] as Record<string, unknown> | undefined;
    if (!rot || typeof rot !== 'object') return '';
    const carried = Number(rot['carried'] ?? 0) || 0;
    const total = Number(rot['total'] ?? 0) || 0;
    const hasBrief = Boolean(rot['has_brief']);
    const parts: string[] = [];
    if (carried > 0) parts.push(`${carried}/${total} messages`);
    if (hasBrief) parts.push('full-source brief');
    return parts.length > 0
      ? `Continued in a fresh session (carried over ${parts.join(' + ')})`
      : 'Continued in a fresh session';
  }

  formatTokens(n: number): string {
    if (!Number.isFinite(n) || n <= 0) return '0';
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1)}k`;
    return String(Math.round(n));
  }

  readonly shortModel = shortModelName;

  onDraftInput(val: string): void {
    this.draft.set(val);
    this.ws.setChatDraft(this.chatId(), val);
    if (val.startsWith('/')) {
      this.slashIndex.set(0);
    } else if (this.slashButtonOpen()) {
      this.slashButtonOpen.set(false);
    }
  }

  toggleSlashMenu(ev?: Event): void {
    ev?.stopPropagation();
    const opening = !this.slashButtonOpen();
    this.slashButtonOpen.set(opening);
    if (opening) {
      this.linkMenuOpen.set(false);
      this.optionsMenuOpen.set(false);
      this.modelMenuOpen.set(false);
      this.contextMenuOpen.set(false);
      this.pageContextMenuOpen.set(false);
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
    const m = raw.match(/^\/([a-z0-9_-]+)(?:\s+([\s\S]*))?$/i);
    if (!m) return { mode: null, rest: raw };
    const token = m[1].toLowerCase();
    let mapped: string | undefined = COMMAND_ALIASES[token];
    if (!mapped) {
      const dyn = this.slashModes().find(
        (opt) => opt.key.toLowerCase() === token || opt.command.slice(1).toLowerCase() === token,
      );
      mapped = dyn?.key;
    }
    if (!mapped || (mapped === 'viz' && this.mode() === 'manuscript')) return { mode: null, rest: raw };
    return { mode: mapped, rest: (m[2] ?? '').trim() };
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
            this.setDraft('/viz ');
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

  submit(): void {
    const raw = this.draft().trim();
    const cid = this.chatId();
    if (!raw || !cid) return;
    this.slashButtonOpen.set(false);
    this.stickToBottom = true;

    const parsed = this.parseLeadingSlash(raw);
    if (parsed.mode === 'compact') {
      this.setDraft('');
      void this.compactChat();
      return;
    }
    if (parsed.mode === 'viz' && this.mode() !== 'manuscript') {
      if (!parsed.rest) {
        this.setDraft('/viz ');
        this.toast.show('Describe what to visualize after /viz', 'info');
        return;
      }
      const effectiveStance = this.normalizedStance();
      const snapSel = this.selection().trim() || undefined;
      if (snapSel) this.selectionConsumed.emit();
      this.setDraft('');
      if (this.isRunning()) {
        const wasEmpty = this.queuedMessages().length === 0;
        this.ws.enqueueChatMessage(cid, { rawDraft: raw, content: raw, stance: effectiveStance, selection: snapSel });
        if (wasEmpty) this.ws.setChatQueuePaused(cid, false);
        queueMicrotask(() => this.draftInput()?.nativeElement.focus());
        return;
      }
      this.dispatchTurn(cid, raw, raw, effectiveStance, snapSel);
      return;
    }
    if (parsed.mode && !parsed.rest) {
      // Bare "/brainstorm" or "/discuss" -> switch active discussion mode cleanly
      this.stanceChange.emit(parsed.mode);
      this.setDraft('');
      const meta = this.slashModes().find((m) => m.key === parsed.mode);
      this.toast.show(parsed.mode === 'discuss' ? 'Discuss mode' : `${meta?.label ?? parsed.mode} mode active`, 'info');
      return;
    }

    const effectiveStance = parsed.mode ?? this.normalizedStance();
    const content = parsed.mode ? parsed.rest : raw;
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

  async copyMessage(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      this.toast.show('Message copied', 'success');
    } catch {
      this.toast.show('Clipboard copy failed', 'error');
    }
  }
}

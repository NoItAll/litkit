import {
  AfterViewInit,
  CSP_NONCE,
  Component,
  ElementRef,
  HostListener,
  OnDestroy,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { autocompletion } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { EditorSelection, EditorState, Extension, Prec, StateField } from '@codemirror/state';
import { DecorationSet, EditorView, keymap, placeholder as cmPlaceholder } from '@codemirror/view';
import { GFM } from '@lezer/markdown';
import { Router } from '@angular/router';
import { ApiService } from '../core/api.service';
import { CiteModalService } from '../core/cite-modal.service';
import {
  type LivePreviewCallbacks,
  buildLiveDecorations,
  findActiveMathContext,
  isCursorInsideMath,
  latexCompletionSource,
  refreshLiveEffect,
} from '../core/cm-live-preview';
import { EventsService, watchEventsTables } from '../core/events.service';
import { computePrefixLinesChanges, computeWrapEdit } from '../core/markdown-ast';
import { MERMAID_TEMPLATES, MermaidTemplate } from '../core/math-symbols';
import { getCspNonce } from '../core/mermaid-sanitizer';
import { type ReferenceSuggestion, fetchReferenceSuggestions } from '../core/reference-suggest';
import { ThemeService, isThemeDark } from '../core/theme.service';
import {
  type NoteTodoItem,
  type NoteTodoListResponse,
  type TodoBlockConfig,
  addDaysIso,
  isValidIsoDate,
  localTodayIso,
} from '../core/todo-block';
import { ToastService } from '../core/toast.service';
import { extractError } from '../core/ui-utils';
import { WorkspaceStateService } from '../core/workspace-state.service';
import { MathSymbolPickerComponent } from './math-symbol-picker.component';
import { SafeMathComponent } from './safe-math.component';

export type { ReferenceSuggestion } from '../core/reference-suggest';

const FILTER_PREFIXES: ReadonlyArray<{ prefix: string; label: string }> = [
  { prefix: 'source:', label: 'source:' },
  { prefix: 'note:', label: 'note:' },
  { prefix: 'rq:', label: 'rq:' },
  { prefix: 'finding:', label: 'finding:' },
  { prefix: 'claim:', label: 'claim:' },
  { prefix: 'quote:', label: 'quote:' },
  { prefix: 'collection:', label: 'collection:' },
  { prefix: 'review:', label: 'review:' },
  { prefix: 'viz:', label: 'viz:' },
  { prefix: 'map:', label: 'map:' },
  { prefix: 'compare:', label: 'compare:' },
];

@Component({
  selector: 'lk-note-editor',
  standalone: true,
  imports: [SafeMathComponent, MathSymbolPickerComponent],
  template: `
    <div class="editor-shell">
      <div class="fmt-toolbar" role="toolbar" aria-label="Markdown formatting">
        <div class="tb-group">
          <button type="button" class="ghost sm" (mousedown)="$event.preventDefault()" (click)="prefixLine('# ')" title="Heading 1">H1</button>
          <button type="button" class="ghost sm" (mousedown)="$event.preventDefault()" (click)="prefixLine('## ')" title="Heading 2">H2</button>
          <button type="button" class="ghost sm" (mousedown)="$event.preventDefault()" (click)="wrapSelection('**', '**')" title="Bold (Cmd/Ctrl+B)"><strong>B</strong></button>
          <button type="button" class="ghost sm" (mousedown)="$event.preventDefault()" (click)="wrapSelection('*', '*')" title="Italic (Cmd/Ctrl+I)"><em>I</em></button>
          <button type="button" class="ghost sm" (mousedown)="$event.preventDefault()" (click)="wrapSelection('\`', '\`')" title="Inline code"><code class="mono">&lt;/&gt;</code></button>
          <button type="button" class="ghost sm" (mousedown)="$event.preventDefault()" (click)="prefixLine('> ')" title="Quote">❝</button>
          <button type="button" class="ghost sm" (mousedown)="$event.preventDefault()" (click)="prefixLine('- [ ] ')" title="Task checklist">☑</button>
          <div class="due-menu-wrap">
            <button
              type="button"
              class="ghost sm"
              (mousedown)="$event.preventDefault()"
              (click)="toggleDueMenu($event)"
              [attr.aria-expanded]="dueMenuOpen()"
              title="Add or set TODO deadline (@due(YYYY-MM-DD))"
            >
              📅 Due ▾
            </button>
            @if (dueMenuOpen()) {
              <div class="due-dropdown" role="menu" (click)="$event.stopPropagation()">
                <div class="due-presets">
                  <button type="button" class="ghost sm" (mousedown)="$event.preventDefault()" (click)="insertDueOffset(0)">Today</button>
                  <button type="button" class="ghost sm" (mousedown)="$event.preventDefault()" (click)="insertDueOffset(1)">Tomorrow</button>
                  <button type="button" class="ghost sm" (mousedown)="$event.preventDefault()" (click)="insertDueOffset(4)">+4 days</button>
                  <button type="button" class="ghost sm" (mousedown)="$event.preventDefault()" (click)="insertDueOffset(7)">+7 days</button>
                </div>
                <div class="due-custom-row">
                  <input
                    #customDueInput
                    type="date"
                    class="due-date-in"
                    aria-label="Custom due date"
                    [value]="defaultDueInputDate()"
                  />
                  <button
                    type="button"
                    class="primary sm"
                    (mousedown)="$event.preventDefault()"
                    (click)="insertDueDate(customDueInput.value)"
                  >
                    Set
                  </button>
                </div>
              </div>
            }
          </div>
          <button
            type="button"
            class="ghost sm"
            (mousedown)="$event.preventDefault()"
            (click)="insertTodoContainer()"
            title="Insert TODO-Item Container collecting tasks across notes"
          >
            ☰ TODOs
          </button>
        </div>

        <span class="tb-sep" aria-hidden="true"></span>

        <div class="tb-group">
          <button
            type="button"
            class="ghost sm"
            (mousedown)="$event.preventDefault()"
            (click)="triggerLinkPicker()"
            [title]="scope() === 'grading' ? 'Insert reference to a grading note (Cmd/Ctrl+K or type [[)' : 'Insert reference to source, note, RQ, finding, claim, collection, review, or viz (Cmd/Ctrl+K or type [[)'"
          >
            [[ Link
          </button>
          <button
            type="button"
            class="ghost sm"
            (mousedown)="$event.preventDefault()"
            (click)="insertMathDelimiter(false)"
            title="Insert inline math ($…$)"
          >
            $x$
          </button>
          <button
            type="button"
            class="ghost sm"
            (mousedown)="$event.preventDefault()"
            (click)="insertMathDelimiter(true)"
            title="Insert display equation block ($$…$$)"
          >
            $$
          </button>
          <button
            type="button"
            class="ghost sm"
            (mousedown)="$event.preventDefault()"
            (click)="symbolPickerOpen.set(true)"
            title="Find & insert mathematical symbols (Cmd/Ctrl+Shift+M)"
          >
            ∑ Symbols
          </button>

          <div class="mmd-menu-wrap">
            <button
              type="button"
              class="ghost sm"
              (mousedown)="$event.preventDefault()"
              (click)="toggleMermaidMenu($event)"
              [attr.aria-expanded]="mermaidMenuOpen()"
              title="Insert Mermaid diagram"
            >
              ◇ Mermaid ▾
            </button>
            @if (mermaidMenuOpen()) {
              <div class="mmd-dropdown" role="menu" (click)="$event.stopPropagation()">
                @for (tpl of mermaidTemplates; track tpl.id) {
                  <button type="button" class="mmd-item" role="menuitem" (mousedown)="$event.preventDefault()" (click)="insertMermaidTemplate(tpl)">
                    <span class="mmd-item-title">{{ tpl.label }}</span>
                    <span class="muted mmd-item-desc">{{ tpl.description }}</span>
                  </button>
                }
              </div>
            }
          </div>
        </div>
      </div>

      @if (activeMath(); as am) {
        <div class="live-math-bar" aria-live="polite">
          <span class="live-math-lbl muted">Formula preview</span>
          <div class="live-math-render">
            <lk-safe-math [tex]="am.tex" [display]="am.display" />
          </div>
        </div>
      }

      <div class="cm-container" [class.source-mode]="mode() === 'source'">
        <div #editorHost class="cm-host"></div>

        @if (refPickerOpen()) {
          <div #refPopup class="ref-popup" role="listbox" aria-label="Insert reference" (mousedown)="$event.preventDefault()">
            <div class="ref-hint">
              <div class="ref-hint-top">
                <span class="ref-hint-title">{{ scope() === 'grading' ? 'Link grading note' : 'Filter by type' }}</span>
              </div>
              @if (scope() !== 'grading') {
                <div class="ref-prefix-chips">
                  @for (p of filterPrefixes; track p.prefix) {
                    <button
                      type="button"
                      class="prefix-chip mono"
                      [class.active]="activeRefFilter() === p.prefix.slice(0, -1) || (p.prefix === 'source:' && activeRefFilter() === 'paper')"
                      (click)="applyFilterPrefix(p.prefix)"
                    >
                      {{ p.label }}
                    </button>
                  }
                </div>
              }
            </div>

            <div class="ref-results">
              @if (refLoading()) {
                <div class="ref-empty muted">Searching…</div>
              } @else if (refItems().length === 0) {
                <div class="ref-empty muted">No matching items. Try another term or clear the type prefix.</div>
              } @else {
                @for (item of refItems(); track item.kind + ':' + item.id; let idx = $index) {
                  <button
                    type="button"
                    class="ref-row"
                    role="option"
                    [attr.aria-selected]="idx === refSelectedIdx()"
                    [class.active]="idx === refSelectedIdx()"
                    (mousemove)="onRefRowMouseMove(idx)"
                    (click)="acceptReference(item)"
                  >
                    <div class="ref-row-main">
                      <span class="ref-badge" [attr.data-kind]="item.kind">{{ item.badge }}</span>
                      <span class="ref-label">{{ item.label }}</span>
                    </div>
                    @if (item.subtitle) {
                      <div class="ref-sub muted mono">{{ item.subtitle }}</div>
                    }
                  </button>
                }
              }
            </div>
          </div>
        }
      </div>
    </div>

    @if (symbolPickerOpen()) {
      <lk-math-symbol-picker
        (symbolSelected)="onSymbolSelected($event)"
        (closed)="symbolPickerOpen.set(false)"
      />
    }
  `,
  styles: [`
    :host { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; }
    .editor-shell {
      display: flex;
      flex-direction: column;
      flex: 1 1 auto;
      min-height: 0;
      position: relative;
      background: var(--surface);
    }
    .fmt-toolbar {
      display: flex;
      align-items: center;
      gap: 0.35rem;
      padding: 0.35rem 1rem;
      border-bottom: 1px solid var(--border);
      background: var(--surface-2);
      flex-wrap: wrap;
    }
    .tb-group { display: inline-flex; align-items: center; gap: 0.15rem; flex-wrap: wrap; }
    .tb-sep { width: 1px; height: 18px; background: var(--border); margin: 0 0.2rem; }
    .mmd-menu-wrap, .due-menu-wrap { position: relative; }
    .mmd-dropdown {
      position: absolute;
      left: 0;
      top: calc(100% + 4px);
      width: 240px;
      padding: 4px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      box-shadow: var(--shadow-md);
      z-index: 60;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .due-dropdown {
      position: absolute;
      left: 0;
      top: calc(100% + 4px);
      width: 248px;
      padding: 0.45rem;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      box-shadow: var(--shadow-md);
      z-index: 60;
      display: flex;
      flex-direction: column;
      gap: 0.4rem;
    }
    .due-presets { display: flex; flex-wrap: wrap; gap: 0.25rem; }
    .due-custom-row { display: flex; align-items: center; gap: 0.35rem; }
    .due-date-in { flex: 1 1 auto; min-height: 28px; font-size: 0.8rem; }
    .mmd-item {
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: 0.08rem;
      width: 100%;
      padding: 0.38rem 0.55rem;
      border: 0;
      border-radius: var(--radius-sm);
      background: transparent;
      text-align: left;
      white-space: normal;
      min-height: 0;
    }
    .mmd-item:hover { background: var(--hover); }
    .mmd-item-title { font-size: 0.83rem; font-weight: 560; color: var(--text); }
    .mmd-item-desc { font-size: var(--text-xs, 0.79rem); }

    .live-math-bar {
      display: flex;
      align-items: center;
      gap: 0.75rem;
      padding: 0.38rem 1.25rem;
      border-bottom: 1px solid var(--border);
      background: var(--accent-soft);
      overflow-x: auto;
    }
    .live-math-lbl {
      font-size: var(--text-xs, 0.79rem);
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      white-space: nowrap;
    }
    .live-math-render { flex: 1 1 auto; }

    .cm-container {
      flex: 1 1 auto;
      min-height: 0;
      width: 100%;
      position: relative;
      display: flex;
      flex-direction: column;
    }
    .cm-host {
      flex: 1 1 auto;
      min-height: 0;
      width: 100%;
      display: flex;
      flex-direction: column;
    }
    :host ::ng-deep .cm-editor {
      flex: 1 1 auto;
      height: 100%;
      width: 100%;
      min-height: 0;
      background: var(--surface);
      color: var(--text);
      font-family: var(--font-read);
      font-size: 1rem;
      line-height: 1.72;
    }
    .source-mode ::ng-deep .cm-editor {
      font-family: var(--font-mono);
      font-size: 0.86rem;
      line-height: 1.62;
    }
    :host ::ng-deep .cm-editor.cm-focused { outline: none; }
    :host ::ng-deep .cm-scroller { flex: 1 1 auto; padding: 1.25rem 1.75rem 3rem; font-family: inherit; overflow: auto; }
    .source-mode ::ng-deep .cm-scroller { padding: 1rem 1.25rem 2.5rem; }
    :host ::ng-deep .cm-content { width: 100%; max-width: none; margin: 0; min-height: 100%; caret-color: var(--accent); }
    .source-mode ::ng-deep .cm-content { max-width: none; margin: 0; }
    :host ::ng-deep .cm-cursor { border-left-color: var(--accent); }
    :host ::ng-deep .cm-selectionBackground { background: var(--accent-soft) !important; }

    /* Live Preview typography */
    :host ::ng-deep .cm-lk-h { font-family: var(--font-ui); font-weight: 680; color: var(--text); padding-top: 0.35rem; }
    :host ::ng-deep .cm-lk-h1 { font-size: 1.5rem; letter-spacing: -0.02em; line-height: 1.3; }
    :host ::ng-deep .cm-lk-h2 { font-size: 1.24rem; letter-spacing: -0.015em; line-height: 1.35; }
    :host ::ng-deep .cm-lk-h3 { font-size: 1.06rem; }
    :host ::ng-deep .cm-lk-h4, :host ::ng-deep .cm-lk-h5, :host ::ng-deep .cm-lk-h6 { font-size: 0.94rem; color: var(--muted); }
    :host ::ng-deep .cm-lk-bold { font-weight: 700; }
    :host ::ng-deep .cm-lk-italic { font-style: italic; }
    :host ::ng-deep .cm-lk-strike { text-decoration: line-through; color: var(--muted); }
    :host ::ng-deep .cm-lk-code {
      font-family: var(--font-mono);
      font-size: 0.85em;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 4px;
      padding: 0.03rem 0.28rem;
    }
    :host ::ng-deep .cm-lk-codeblock-line {
      font-family: var(--font-mono);
      font-size: 0.85rem;
      background: var(--surface-2);
      padding-left: 0.65rem;
      padding-right: 0.65rem;
    }
    :host ::ng-deep .cm-lk-quote {
      border-left: 3px solid var(--border-strong);
      background: var(--surface-2);
      padding-left: 0.75rem;
      color: var(--muted);
    }
    :host ::ng-deep .cm-lk-callout {
      border-left: 3px solid var(--accent);
      background: var(--accent-soft);
      padding-left: 0.75rem;
    }
    :host ::ng-deep .cm-lk-callout-gap { border-left-color: var(--stale-fg); background: var(--stale-bg); }
    :host ::ng-deep .cm-lk-callout-warning { border-left-color: var(--warn-fg); background: var(--warn-bg); }
    :host ::ng-deep .cm-lk-task { vertical-align: middle; margin-right: 0.25rem; cursor: pointer; accent-color: var(--accent); }
    :host ::ng-deep .cm-lk-task-done { color: var(--muted); text-decoration: line-through; }
    :host ::ng-deep .cm-lk-hr { border: 0; border-top: 1px solid var(--border); margin: 0.75rem 0; }
    :host ::ng-deep .cm-lk-cite {
      display: inline-flex;
      align-items: center;
      min-height: 0;
      padding: 0.03rem 0.45rem;
      margin: 0 0.08rem;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--accent-soft);
      color: var(--accent);
      font-family: var(--font-ui);
      font-size: 0.84em;
      font-weight: 560;
      line-height: 1.38;
      cursor: pointer;
    }
    :host ::ng-deep .cm-lk-cite:hover {
      background: var(--accent);
      color: var(--accent-ink);
      border-color: var(--accent);
    }
    :host ::ng-deep .cm-lk-math-inline {
      display: inline-block;
      padding: 0 0.14rem;
      border-radius: 4px;
      cursor: pointer;
    }
    :host ::ng-deep .cm-lk-math-inline:hover { background: var(--accent-soft); }
    :host ::ng-deep .cm-lk-math-block {
      display: block;
      margin: 0.55rem 0;
      padding: 0.55rem 0.85rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface-2);
      text-align: center;
      overflow-x: auto;
      cursor: pointer;
    }
    :host ::ng-deep .cm-lk-math-block:hover { border-color: var(--accent); }
    :host ::ng-deep .cm-lk-math-src {
      font-family: var(--font-mono);
      font-size: 0.88em;
      background: var(--accent-soft);
      border-radius: 3px;
    }
    :host ::ng-deep .cm-lk-math-err {
      font-family: var(--font-mono);
      font-size: 0.82em;
      color: var(--danger-fg);
      background: var(--danger-bg);
      padding: 0.05rem 0.35rem;
      border-radius: 4px;
    }
    :host ::ng-deep .cm-lk-mermaid {
      margin: 0.65rem 0;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface);
      overflow: hidden;
    }
    :host ::ng-deep .cm-lk-mermaid-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0.2rem 0.6rem;
      border-bottom: 1px solid var(--border);
      background: var(--surface-2);
      font-size: var(--text-xs, 0.79rem);
      color: var(--muted);
    }
    :host ::ng-deep .cm-lk-mermaid-actions { display: inline-flex; gap: 0.25rem; }
    :host ::ng-deep .cm-lk-mermaid-body {
      padding: 0.75rem;
      overflow-x: auto;
      display: flex;
      justify-content: center;
      cursor: pointer;
    }
    :host ::ng-deep .cm-lk-mermaid-err {
      margin: 0;
      color: var(--danger-fg);
      font-size: 0.78rem;
      white-space: pre-wrap;
    }
    :host ::ng-deep .cm-lk-due {
      display: inline-flex;
      align-items: center;
      padding: 0.03rem 0.42rem;
      margin: 0 0.1rem;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--surface-2);
      color: var(--muted);
      font-family: var(--font-ui);
      font-size: 0.76em;
      white-space: nowrap;
      vertical-align: baseline;
    }
    :host ::ng-deep .cm-lk-due[data-tone='overdue'] { background: var(--danger-bg); color: var(--danger-fg); border-color: transparent; font-weight: 600; }
    :host ::ng-deep .cm-lk-due[data-tone='soon'] { background: var(--warn-bg); color: var(--warn-fg); border-color: transparent; font-weight: 550; }
    :host ::ng-deep .cm-lk-due[data-tone='done'] { opacity: 0.7; }
    :host ::ng-deep .cm-lk-todo {
      margin: 0.65rem 0;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface-2);
      font-family: var(--font-ui);
      font-size: 0.85rem;
      overflow: hidden;
    }
    :host ::ng-deep .cm-lk-todo-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;
      padding: 0.38rem 0.65rem;
      border-bottom: 1px solid var(--border);
      background: var(--surface);
    }
    :host ::ng-deep .cm-lk-todo-head-left,
    :host ::ng-deep .cm-lk-todo-head-right { display: inline-flex; align-items: center; gap: 0.45rem; }
    :host ::ng-deep .cm-lk-todo-title { font-weight: 650; font-size: 0.83rem; }
    :host ::ng-deep .cm-lk-todo-count {
      font-size: 0.72rem;
      padding: 0.04rem 0.4rem;
      border-radius: 999px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      color: var(--muted);
    }
    :host ::ng-deep .cm-lk-todo-done-toggle {
      display: inline-flex;
      align-items: center;
      gap: 0.28rem;
      font-size: 0.75rem;
      color: var(--muted);
      cursor: pointer;
    }
    :host ::ng-deep .cm-lk-todo-filters {
      display: flex;
      flex-direction: column;
      gap: 0.35rem;
      padding: 0.42rem 0.65rem;
      border-bottom: 1px solid var(--border);
    }
    :host ::ng-deep .cm-lk-todo-filter-row { display: flex; align-items: center; flex-wrap: wrap; gap: 0.38rem; }
    :host ::ng-deep .cm-lk-todo-select,
    :host ::ng-deep .cm-lk-todo-date-in { min-height: 26px; font-size: 0.77rem; padding: 0.1rem 0.38rem; max-width: 190px; }
    :host ::ng-deep .cm-lk-todo-days-wrap { display: inline-flex; align-items: center; gap: 0.25rem; font-size: 0.77rem; }
    :host ::ng-deep .cm-lk-todo-days-in { width: 54px; min-height: 26px; font-size: 0.77rem; padding: 0.1rem 0.3rem; }
    :host ::ng-deep .cm-lk-todo-chips { display: flex; flex-wrap: wrap; align-items: center; gap: 0.28rem; }
    :host ::ng-deep .cm-lk-todo-chip {
      display: inline-flex;
      align-items: center;
      gap: 0.25rem;
      font-size: 0.73rem;
      padding: 0.08rem 0.4rem;
      border-radius: 999px;
      background: var(--surface);
      border: 1px solid var(--border);
    }
    :host ::ng-deep .cm-lk-todo-chip-x {
      min-height: 0;
      padding: 0 0.15rem;
      border: 0;
      background: transparent;
      color: var(--muted);
      cursor: pointer;
      font-size: 0.85rem;
      line-height: 1;
    }
    :host ::ng-deep .cm-lk-todo-chip-x:hover { color: var(--danger-fg); }
    :host ::ng-deep .cm-lk-todo-clear { font-size: 0.72rem; min-height: 22px; padding: 0.05rem 0.35rem; }
    :host ::ng-deep .cm-lk-todo-list { list-style: none; margin: 0; padding: 0.25rem 0.65rem 0.4rem; display: flex; flex-direction: column; gap: 0.25rem; }
    :host ::ng-deep .cm-lk-todo-row {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 0.42rem;
      padding: 0.26rem 0;
      border-bottom: 1px solid var(--border);
    }
    :host ::ng-deep .cm-lk-todo-row:last-child { border-bottom: 0; }
    :host ::ng-deep .cm-lk-todo-row.done .cm-lk-todo-text { text-decoration: line-through; color: var(--muted); }
    :host ::ng-deep .cm-lk-todo-cb { margin: 0; accent-color: var(--accent); cursor: pointer; }
    :host ::ng-deep .cm-lk-todo-text { flex: 1 1 160px; min-width: 0; overflow-wrap: break-word; }
    :host ::ng-deep .cm-lk-todo-file {
      min-height: 22px;
      padding: 0.05rem 0.4rem;
      font-size: 0.72rem;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--accent);
      cursor: pointer;
      white-space: nowrap;
    }
    :host ::ng-deep .cm-lk-todo-file:hover { background: var(--accent-soft); border-color: var(--accent); }
    :host ::ng-deep .cm-lk-todo-empty { padding: 0.6rem 0.7rem; font-size: 0.79rem; }
    :host ::ng-deep .cm-lk-todo-err { color: var(--danger-fg); }

    /* Reference [[ autocomplete popup */
    .ref-popup {
      position: fixed;
      width: min(460px, 92vw);
      max-height: 360px;
      display: flex;
      flex-direction: column;
      background: var(--surface);
      border: 1px solid var(--border-strong);
      border-radius: var(--radius);
      box-shadow: var(--shadow-md);
      z-index: 80;
      overflow: hidden;
    }
    .ref-hint {
      padding: 0.45rem 0.65rem;
      border-bottom: 1px solid var(--border);
      background: var(--surface-2);
      display: flex;
      flex-direction: column;
      gap: 0.3rem;
    }
    .ref-hint-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;
      font-size: var(--text-xs, 0.79rem);
    }
    .ref-hint-title { font-weight: 650; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); }
    .ref-prefix-chips { display: flex; flex-wrap: wrap; gap: 0.22rem; }
    .prefix-chip {
      min-height: 22px;
      padding: 0.06rem 0.42rem;
      font-size: var(--text-xs, 0.79rem);
      border-radius: 4px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--muted);
    }
    .prefix-chip:hover, .prefix-chip.active {
      background: var(--accent-soft);
      color: var(--accent);
      border-color: var(--accent);
    }
    .ref-results {
      flex: 1 1 auto;
      overflow-y: auto;
      padding: 0.3rem;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .ref-empty { padding: 0.9rem 0.6rem; text-align: center; font-size: 0.82rem; }
    .ref-row {
      flex: 0 0 auto;
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: 0.16rem;
      width: 100%;
      padding: 0.45rem 0.58rem;
      border: 1px solid transparent;
      border-radius: var(--radius-sm);
      background: transparent;
      text-align: left;
      white-space: normal;
      min-height: 36px;
      line-height: 1.35;
    }
    .ref-row.active, .ref-row:hover {
      background: var(--accent-soft);
      border-color: var(--border);
    }
    .ref-row-main { display: flex; align-items: center; gap: 0.45rem; width: 100%; min-width: 0; line-height: 1.35; }
    .ref-badge {
      flex: 0 0 auto;
      font-size: var(--text-xs, 0.79rem);
      font-weight: 650;
      padding: 0.04rem 0.38rem;
      border-radius: 4px;
      background: var(--surface-2);
      color: var(--muted);
      border: 1px solid var(--border);
    }
    .ref-badge[data-kind='paper'] { background: var(--accent-soft); color: var(--accent); border-color: transparent; }
    .ref-badge[data-kind='note'] { background: var(--ok-bg); color: var(--ok-fg); border-color: transparent; }
    .ref-badge[data-kind='rq'] { background: var(--stale-bg); color: var(--stale-fg); border-color: transparent; }
    .ref-badge[data-kind='collection'], .ref-badge[data-kind='review'], .ref-badge[data-kind='viz'], .ref-badge[data-kind='map'], .ref-badge[data-kind='compare'] {
      background: var(--warn-bg);
      color: var(--warn-fg);
      border-color: transparent;
    }
    .ref-label {
      font-size: 0.85rem;
      font-weight: 560;
      color: var(--text);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .ref-sub {
      font-size: var(--text-xs, 0.79rem);
      line-height: 1.35;
      max-width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
  `],
})
export class NoteEditorComponent implements AfterViewInit, OnDestroy {
  private readonly api = inject(ApiService);
  private readonly citeModal = inject(CiteModalService);
  private readonly events = inject(EventsService);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);
  private readonly ws = inject(WorkspaceStateService);
  private readonly theme = inject(ThemeService);
  private readonly injectedNonce = inject(CSP_NONCE, { optional: true });
  private readonly hostEl = inject(ElementRef<HTMLElement>);

  readonly value = input<string>('');
  readonly docKey = input<string>('');
  readonly mode = input<'live' | 'source'>('live');
  readonly scope = input<'research' | 'grading'>('research');
  readonly notes = input<Record<string, unknown>[]>([]);
  readonly folders = input<Array<{ id: string; path: string }>>([]);
  readonly beforeTodoToggle = input<((slug: string) => Promise<void>) | null>(null);
  readonly afterTodoToggle = input<((slug: string) => Promise<void>) | null>(null);
  private readonly researchPlaceholderText =
    'Write in Markdown… Type [[ to link sources, notes, RQs, claims, collections, reviews, or viz (filter with e.g. collection:). Use $…$ for math, ```mermaid for diagrams, or ```todo for TODO containers.';
  private readonly gradingPlaceholderText =
    'Write in Markdown… Type [[ to link other grading notes. Use $…$ for math, ```mermaid for diagrams, or ```todo for grading TODO containers.';

  readonly valueChange = output<string>();
  readonly blurSave = output<void>();
  readonly manualSave = output<void>();

  readonly mermaidTemplates = MERMAID_TEMPLATES;
  readonly filterPrefixes = FILTER_PREFIXES;
  readonly mermaidMenuOpen = signal(false);
  readonly dueMenuOpen = signal(false);
  readonly symbolPickerOpen = signal(false);
  readonly activeMath = signal<{ tex: string; display: boolean } | null>(null);
  private readonly todoRefreshers = new Set<() => void>();

  // Reference [[ picker state
  readonly refPickerOpen = signal(false);
  readonly refLoading = signal(false);
  readonly refItems = signal<ReferenceSuggestion[]>([]);
  readonly refSelectedIdx = signal(0);
  readonly activeRefFilter = signal<string | null>(null);
  private readonly refAnchorPos = signal<number | null>(null);

  private readonly editorHost = viewChild<ElementRef<HTMLElement>>('editorHost');
  private readonly refPopup = viewChild<ElementRef<HTMLElement>>('refPopup');

  private view: EditorView | null = null;
  private extensions: Extension[] = [];
  private loadedDocKey = '';
  private applyingExternal = false;
  private refRange: { from: number; to: number } | null = null;
  private refTimer: ReturnType<typeof setTimeout> | null = null;
  private refReqSeq = 0;
  private refPendingQuery = '';
  private refLoadedQuery: string | null = null;
  private acceptOnLoad = false;
  private refInsertedByButton = false;
  private scrollListener: (() => void) | null = null;

  private readonly effectiveTheme = computed<'dark' | 'light'>(() => (isThemeDark(this.theme) ? 'dark' : 'light'));

  constructor() {

    effect(() => {
      const incoming = this.value();
      const key = this.docKey();
      if (!this.view) return;
      if (key !== this.loadedDocKey) {
        this.loadedDocKey = key;
        this.closeRefPicker();
        this.mermaidMenuOpen.set(false);
        this.dueMenuOpen.set(false);
        this.activeMath.set(null);
        this.applyingExternal = true;
        try {
          this.view.setState(EditorState.create({ doc: incoming, extensions: this.extensions }));
          this.view.scrollDOM.scrollTop = 0;
        } finally {
          this.applyingExternal = false;
        }
        return;
      }
      const cur = this.view.state.doc.toString();
      if (incoming === cur) return;
      this.applyingExternal = true;
      try {
        const prevSel = this.view.state.selection.main;
        const maxPos = incoming.length;
        const anchor = Math.max(0, Math.min(prevSel.anchor, maxPos));
        const head = Math.max(0, Math.min(prevSel.head, maxPos));
        this.view.dispatch({
          changes: { from: 0, to: cur.length, insert: incoming },
          selection: EditorSelection.single(anchor, head),
        });
      } finally {
        this.applyingExternal = false;
      }
    });

    effect(() => {
      // Recompute live decorations whenever mode or theme changes
      this.mode();
      this.effectiveTheme();
      if (this.view) {
        this.view.dispatch({ effects: refreshLiveEffect.of(null) });
      }
    });

    effect(() => {
      // Refresh mounted live TODO widgets in place when todo_upcoming_days changes in Settings
      this.ws.settings()?.['todo_upcoming_days'];
      untracked(() => this.refreshTodoWidgetsInPlace());
    });

    watchEventsTables(this.events, new Set(['notes', 'note_folders']), () => {
      this.refreshTodoWidgetsInPlace();
    }, { loadImmediately: false });

    effect(() => {
      const open = this.refPickerOpen();
      const pos = this.refAnchorPos();
      this.refItems();
      this.refLoading();
      const pop = this.refPopup()?.nativeElement;
      if (open && pos !== null && this.view && pop) {
        this.positionRefPopup(this.view, pos, pop);
      }
    });
  }

  ngAfterViewInit(): void {
    const host = this.editorHost()?.nativeElement;
    if (!host) return;

    const nonce = this.injectedNonce || getCspNonce();
    const callbacks: LivePreviewCallbacks = {
      isLive: () => this.mode() === 'live',
      getTheme: () => this.effectiveTheme(),
      getNonce: () => this.injectedNonce || getCspNonce(),
      onOpenTarget: (target) => this.citeModal.openTarget(target, { scope: this.scope() }),
      registerTodoRefresher: (fn) => {
        this.todoRefreshers.add(fn);
        return () => this.todoRefreshers.delete(fn);
      },
      fetchTodos: (cfg) => this.fetchLiveTodos(cfg),
      onToggleTodo: (item, done) => this.toggleLiveTodo(item, done),
      getTodoScopeOptions: () => ({
        notes: this.notes()
          .map((n) => ({
            slug: String(n['slug'] ?? ''),
            title: String(n['title'] || n['slug'] || ''),
          }))
          .filter((n) => n.slug),
        folders: this.folders(),
      }),
      onOpenNote: (slug) => {
        const base = this.scope() === 'grading' ? '/grading/notes' : '/notes';
        void this.router.navigate([base, slug]);
      },
    };

    const liveDecoField = StateField.define<DecorationSet>({
      create: (state) => buildLiveDecorations(state, callbacks),
      update: (decos, tr) => {
        if (tr.docChanged || tr.selection || tr.effects.some((e) => e.is(refreshLiveEffect))) {
          return buildLiveDecorations(tr.state, callbacks);
        }
        return decos;
      },
      provide: (f) => EditorView.decorations.from(f),
    });

    const refPickerKeymap = Prec.highest(
      keymap.of([
        {
          key: 'ArrowDown',
          run: () => {
            if (!this.refPickerOpen()) return false;
            const len = this.refItems().length;
            if (len > 0) {
              this.refSelectedIdx.update((i) => (i + 1) % len);
              queueMicrotask(() => this.scrollActiveRefIntoView());
            }
            return true;
          },
        },
        {
          key: 'ArrowUp',
          run: () => {
            if (!this.refPickerOpen()) return false;
            const len = this.refItems().length;
            if (len > 0) {
              this.refSelectedIdx.update((i) => (i - 1 + len) % len);
              queueMicrotask(() => this.scrollActiveRefIntoView());
            }
            return true;
          },
        },
        {
          key: 'Enter',
          run: () => this.acceptOrQueueReference(),
        },
        {
          key: 'Tab',
          run: () => this.acceptOrQueueReference(),
        },
        {
          key: 'Escape',
          run: () => {
            if (!this.refPickerOpen()) return false;
            this.cancelRefPicker();
            return true;
          },
        },
      ]),
    );

    const shortcutKeymap = Prec.high(
      keymap.of([
        {
          key: 'Mod-s',
          run: () => {
            this.manualSave.emit();
            return true;
          },
        },
        {
          key: 'Mod-b',
          run: () => {
            this.wrapSelection('**', '**');
            return true;
          },
        },
        {
          key: 'Mod-i',
          run: () => {
            this.wrapSelection('*', '*');
            return true;
          },
        },
        {
          key: 'Mod-k',
          run: () => {
            this.triggerLinkPicker();
            return true;
          },
        },
        {
          key: 'Mod-Shift-m',
          run: () => {
            this.symbolPickerOpen.set(true);
            return true;
          },
        },
      ]),
    );

    const extensions = [
      ...(nonce ? [EditorView.cspNonce.of(nonce)] : []),
      history(),
      EditorView.lineWrapping,
      markdown({ base: markdownLanguage, extensions: [GFM] }),
      autocompletion({ override: [latexCompletionSource], icons: false }),
      cmPlaceholder(this.scope() === 'grading' ? this.gradingPlaceholderText : this.researchPlaceholderText),
      liveDecoField,
      refPickerKeymap,
      shortcutKeymap,
      keymap.of([indentWithTab, ...defaultKeymap, ...historyKeymap]),
      EditorView.domEventHandlers({
        blur: () => {
          this.blurSave.emit();
        },
      }),
      EditorView.updateListener.of((update) => {
        if (update.docChanged && !this.applyingExternal) {
          this.valueChange.emit(update.state.doc.toString());
        }
        if (update.docChanged || update.selectionSet) {
          this.activeMath.set(findActiveMathContext(update.state));
          this.checkRefTrigger(update.view);
        }
      }),
    ];

    this.extensions = extensions;
    this.loadedDocKey = this.docKey();

    const state = EditorState.create({
      doc: this.value(),
      extensions,
    });

    this.view = new EditorView({ state, parent: host });
    this.scrollListener = () => this.onViewportMove();
    this.view.scrollDOM.addEventListener('scroll', this.scrollListener, { passive: true });
  }

  ngOnDestroy(): void {
    if (this.refTimer) clearTimeout(this.refTimer);
    if (this.view && this.scrollListener) {
      this.view.scrollDOM.removeEventListener('scroll', this.scrollListener);
      this.scrollListener = null;
    }
    this.view?.destroy();
    this.view = null;
  }

  @HostListener('window:scroll')
  @HostListener('window:resize')
  onViewportMove(): void {
    if (!this.refPickerOpen() || !this.view) return;
    const pos = this.refAnchorPos();
    if (pos === null) return;
    const coords = this.view.coordsAtPos(Math.min(pos, this.view.state.doc.length));
    const scrollRect = this.view.scrollDOM.getBoundingClientRect();
    if (!coords || coords.bottom < scrollRect.top || coords.top > scrollRect.bottom) {
      this.closeRefPicker();
      return;
    }
    const pop = this.refPopup()?.nativeElement;
    if (pop) this.positionRefPopup(this.view, pos, pop);
  }

  @HostListener('document:click', ['$event'])
  onDocClick(ev: Event): void {
    const target = ev.target as Node | null;
    if (this.mermaidMenuOpen() && !this.hostEl.nativeElement.querySelector('.mmd-menu-wrap')?.contains(target)) {
      this.mermaidMenuOpen.set(false);
    }
    if (this.dueMenuOpen() && !this.hostEl.nativeElement.querySelector('.due-menu-wrap')?.contains(target)) {
      this.dueMenuOpen.set(false);
    }
    if (this.refPickerOpen() && !this.hostEl.nativeElement.contains(target)) {
      this.closeRefPicker();
    }
  }

  @HostListener('document:keydown.escape')
  onDocEscape(): void {
    if (this.mermaidMenuOpen()) {
      this.mermaidMenuOpen.set(false);
    }
    if (this.dueMenuOpen()) {
      this.dueMenuOpen.set(false);
    }
  }

  onRefRowMouseMove(idx: number): void {
    if (this.refSelectedIdx() !== idx) {
      this.refSelectedIdx.set(idx);
    }
  }

  toggleMermaidMenu(ev: Event): void {
    ev.stopPropagation();
    this.dueMenuOpen.set(false);
    this.mermaidMenuOpen.update((v) => !v);
  }

  toggleDueMenu(ev: Event): void {
    ev.stopPropagation();
    this.mermaidMenuOpen.set(false);
    this.dueMenuOpen.update((v) => !v);
  }

  defaultDueInputDate(): string {
    return addDaysIso(1);
  }

  insertDueOffset(offsetDays: number): void {
    this.insertDueDate(addDaysIso(offsetDays));
  }

  insertDueDate(isoDate: string): void {
    const clean = (isoDate || '').trim();
    if (!isValidIsoDate(clean)) return;
    this.dueMenuOpen.set(false);
    const v = this.view;
    if (!v) return;
    const pos = v.state.selection.main.head;
    const line = v.state.doc.lineAt(pos);
    const text = line.text;
    const dueRe = /@due\(\s*\d{4}-\d{2}-\d{2}\s*\)|(?:(?<=^)|(?<=\s))due:\d{4}-\d{2}-\d{2}(?=$|\s|[,.;:!?)\]])/i;
    const token = `@due(${clean})`;
    let nextLine: string;
    if (dueRe.test(text)) {
      nextLine = text.replace(dueRe, token);
    } else if (/^\s*[-*+]\s+\[[ xX]\]\s+/.test(text)) {
      nextLine = `${text.trimEnd()} ${token}`;
    } else if (!text.trim()) {
      nextLine = `- [ ]  ${token}`;
    } else {
      nextLine = `- [ ] ${text.trim()} ${token}`;
    }
    const cursorPos = !text.trim() ? line.from + 6 : line.from + nextLine.length;
    v.dispatch({
      changes: { from: line.from, to: line.to, insert: nextLine },
      selection: EditorSelection.cursor(cursorPos),
    });
    v.focus();
  }

  insertTodoContainer(): void {
    this.dueMenuOpen.set(false);
    this.mermaidMenuOpen.set(false);
    const v = this.view;
    if (!v) return;
    const { from, to } = v.state.selection.main;
    const prefix = from > 0 && v.state.sliceDoc(from - 1, from) !== '\n' ? '\n\n' : '';
    const block = `${prefix}\`\`\`todo\ndeadline: all\ndone: false\n\`\`\`\n`;
    v.dispatch({
      changes: { from, to, insert: block },
      selection: EditorSelection.cursor(from + block.length),
    });
    v.focus();
  }

  private async fetchLiveTodos(cfg: TodoBlockConfig): Promise<NoteTodoListResponse | null> {
    try {
      const query: Record<string, unknown> = {
        deadline: cfg.deadline,
        include_done: cfg.done,
        today: localTodayIso(),
        scope: this.scope(),
      };
      if (cfg.deadline === 'upcoming' && cfg.days !== null) query['days'] = cfg.days;
      if (cfg.deadline === 'range') {
        if (cfg.from) query['date_from'] = cfg.from;
        if (cfg.to) query['date_to'] = cfg.to;
      }
      if (cfg.files.length > 0) query['notes'] = cfg.files;
      if (cfg.folders.length > 0) query['folders'] = cfg.folders;
      const res = await this.api.client.GET('/api/note-todos', { params: { query: query as never } });
      if (res.error || !res.data) return null;
      return res.data as unknown as NoteTodoListResponse;
    } catch {
      return null;
    }
  }

  private refreshTodoWidgetsInPlace(): void {
    for (const fn of this.todoRefreshers) {
      fn();
    }
  }

  private async toggleLiveTodo(item: NoteTodoItem, done: boolean): Promise<boolean> {
    try {
      const pre = this.beforeTodoToggle();
      if (pre) await pre(item.note_slug);
      const res = await this.api.client.POST('/api/notes/{ref}/todos/toggle', {
        params: { path: { ref: item.note_slug } },
        body: { line_no: item.line_no, done, expected_text: item.raw_text },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not update TODO item'), 'error');
        return false;
      }
      const post = this.afterTodoToggle();
      if (post) await post(item.note_slug);
      return true;
    } catch (err) {
      this.toast.show(extractError(err, 'Could not update TODO item'), 'error');
      return false;
    }
  }

  focus(): void {
    this.view?.focus();
  }

  wrapSelection(before: string, after: string): void {
    const v = this.view;
    if (!v) return;
    const { from, to } = v.state.selection.main;
    const edit = computeWrapEdit(v.state.doc.toString(), from, to, before, after);
    v.dispatch({
      changes: { from: edit.changeFrom, to: edit.changeTo, insert: edit.insert },
      selection: EditorSelection.range(edit.selFrom, edit.selTo),
    });
    v.focus();
  }

  prefixLine(prefix: string): void {
    const v = this.view;
    if (!v) return;
    const { from, to } = v.state.selection.main;
    const doc = v.state.doc;
    const startLine = doc.lineAt(from).number;
    const endPos = to > from && doc.lineAt(to).from === to ? to - 1 : to;
    const endLine = doc.lineAt(endPos).number;
    const targetLines: Array<{ from: number; text: string }> = [];
    for (let n = startLine; n <= endLine; n++) {
      const ln = doc.line(n);
      targetLines.push({ from: ln.from, text: ln.text });
    }
    const specs = computePrefixLinesChanges(targetLines, prefix);
    if (specs.length === 0) {
      v.focus();
      return;
    }
    const changeSet = v.state.changes(specs);
    const nextFrom = changeSet.mapPos(from, 1);
    const nextTo = from === to ? nextFrom : changeSet.mapPos(to, 1);
    v.dispatch({
      changes: changeSet,
      selection: EditorSelection.range(nextFrom, nextTo),
    });
    v.focus();
  }

  insertMathDelimiter(block: boolean): void {
    const v = this.view;
    if (!v) return;
    if (block) {
      const { from, to } = v.state.selection.main;
      const sel = v.state.sliceDoc(from, to);
      const insert = sel ? `\n$$\n${sel}\n$$\n` : `\n$$\n\n$$\n`;
      const cursor = sel ? from + insert.length : from + 4;
      v.dispatch({
        changes: { from, to, insert },
        selection: EditorSelection.cursor(cursor),
      });
      v.focus();
    } else {
      this.wrapSelection('$', '$');
    }
  }

  insertMermaidTemplate(tpl: MermaidTemplate): void {
    this.mermaidMenuOpen.set(false);
    const v = this.view;
    if (!v) return;
    const { from, to } = v.state.selection.main;
    const block = `\n\`\`\`mermaid\n${tpl.code}\n\`\`\`\n`;
    v.dispatch({
      changes: { from, to, insert: block },
      selection: EditorSelection.cursor(from + 12),
    });
    v.focus();
  }

  onSymbolSelected(ev: { tex: string; displayBlock: boolean; cursorOffset?: number }): void {
    const v = this.view;
    if (!v) return;
    const { from, to } = v.state.selection.main;
    const inside = isCursorInsideMath(v.state);
    let insert = ev.tex;
    let cursorPos = from + insert.length + (ev.cursorOffset ?? 0);
    if (!inside) {
      if (ev.displayBlock) {
        insert = `\n$$\n${ev.tex}\n$$\n`;
        cursorPos = from + insert.length - 4 + (ev.cursorOffset ?? 0);
      } else {
        insert = `$${ev.tex}$`;
        cursorPos = from + insert.length - 1 + (ev.cursorOffset ?? 0);
      }
    }
    v.dispatch({
      changes: { from, to, insert },
      selection: EditorSelection.cursor(Math.max(from, Math.min(from + insert.length, cursorPos))),
    });
    v.focus();
  }

  triggerLinkPicker(): void {
    const v = this.view;
    if (!v) return;
    const { from, to } = v.state.selection.main;
    const sel = v.state.sliceDoc(from, to);
    const insert = `[[${sel}`;
    v.dispatch({
      changes: { from, to, insert },
      selection: EditorSelection.cursor(from + insert.length),
    });
    v.focus();
    this.checkRefTrigger(v);
    this.refInsertedByButton = true;
  }

  applyFilterPrefix(prefix: string): void {
    const v = this.view;
    if (!v || !this.refRange) return;
    const { from, to } = this.refRange;
    const rawQuery = v.state.sliceDoc(from + 2, to);
    const term = rawQuery.replace(
      /^(?:paper|source|note|rq|finding|claim|quote|collection|col|review|rev|viz|visualization|map|compare):/i,
      '',
    );
    const insert = `[[${prefix}${term}`;
    v.dispatch({
      changes: { from, to, insert },
      selection: EditorSelection.cursor(from + insert.length),
    });
    v.focus();
    this.checkRefTrigger(v);
  }

  acceptReference(item: ReferenceSuggestion): void {
    const v = this.view;
    if (!v || !this.refRange) return;
    const { from, to } = this.refRange;
    // Check if closing ]] immediately follows cursor
    const after = v.state.sliceDoc(to, Math.min(to + 2, v.state.doc.length));
    const replaceTo = after === ']]' ? to + 2 : to;
    // Always display clean label (never showing collection:/notes:/rev:/viz: prefix)
    const cleanLabel = item.label.replace(/\|/g, ' ').replace(/[\[\]]/g, '').trim();
    const insert = cleanLabel && cleanLabel !== item.target ? `[[${item.target}|${cleanLabel}]]` : `[[${item.target}]]`;
    v.dispatch({
      changes: { from, to: replaceTo, insert },
      selection: EditorSelection.cursor(from + insert.length),
    });
    this.closeRefPicker();
    v.focus();
  }

  private acceptOrQueueReference(): boolean {
    if (!this.refPickerOpen()) return false;
    if (this.refLoading() || this.refLoadedQuery !== this.refPendingQuery) {
      this.acceptOnLoad = true;
      if (this.refTimer) {
        clearTimeout(this.refTimer);
        this.refTimer = null;
        void this.fetchRefSuggestions(this.refPendingQuery);
      }
      return true;
    }
    const item = this.refItems()[this.refSelectedIdx()];
    if (item) {
      this.acceptReference(item);
      return true;
    }
    return false;
  }

  private cancelRefPicker(): void {
    const v = this.view;
    const range = this.refRange;
    const insertedByBtn = this.refInsertedByButton;
    this.closeRefPicker();
    if (insertedByBtn && v && range && range.from + 2 <= v.state.doc.length) {
      if (v.state.sliceDoc(range.from, range.from + 2) === '[[') {
        const nextTo = Math.max(range.from, range.to - 2);
        v.dispatch({
          changes: { from: range.from, to: range.from + 2, insert: '' },
          selection: EditorSelection.range(range.from, nextTo),
        });
      }
    }
  }

  closeRefPicker(): void {
    this.refPickerOpen.set(false);
    this.refAnchorPos.set(null);
    this.refRange = null;
    this.refPendingQuery = '';
    this.refLoadedQuery = null;
    this.acceptOnLoad = false;
    this.refInsertedByButton = false;
    if (this.refTimer) {
      clearTimeout(this.refTimer);
      this.refTimer = null;
    }
  }

  private scrollActiveRefIntoView(): void {
    const pop = this.refPopup()?.nativeElement;
    if (!pop) return;
    const rows = pop.querySelectorAll<HTMLElement>('.ref-row');
    rows[this.refSelectedIdx()]?.scrollIntoView({ block: 'nearest' });
  }

  private checkRefTrigger(v: EditorView): void {
    const pos = v.state.selection.main.head;
    if (!v.state.selection.main.empty) {
      this.closeRefPicker();
      return;
    }
    const line = v.state.doc.lineAt(pos);
    const before = line.text.slice(0, pos - line.from);
    const m = before.match(/\[\[([^\]|\n]*)$/);
    if (!m) {
      if (this.refPickerOpen()) this.closeRefPicker();
      return;
    }
    const start = pos - m[0].length;
    const query = m[1];
    this.refRange = { from: start, to: pos };
    this.refAnchorPos.set(pos);
    this.refPickerOpen.set(true);
    this.refPendingQuery = query;
    this.acceptOnLoad = false;

    if (this.refTimer) clearTimeout(this.refTimer);
    this.refTimer = setTimeout(() => {
      this.refTimer = null;
      void this.fetchRefSuggestions(query);
    }, 80);
  }

  private positionRefPopup(v: EditorView, pos: number, pop: HTMLElement): void {
    requestAnimationFrame(() => {
      if (!pop.isConnected) return;
      const safePos = Math.max(0, Math.min(pos, v.state.doc.length));
      const coords = v.coordsAtPos(safePos);
      if (!coords) return;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const popW = pop.offsetWidth || Math.min(460, vw - 24);
      const popH = pop.offsetHeight || 320;
      const left = Math.max(12, Math.min(coords.left, vw - popW - 12));
      const spaceBelow = vh - coords.bottom - 12;
      const top = spaceBelow >= Math.min(popH, 220)
        ? coords.bottom + 6
        : Math.max(12, coords.top - popH - 6);
      pop.style.left = `${Math.round(left)}px`;
      pop.style.top = `${Math.round(top)}px`;
    });
  }

  private async fetchRefSuggestions(query: string): Promise<void> {
    const seq = ++this.refReqSeq;
    this.refLoading.set(true);
    try {
      const res = await fetchReferenceSuggestions(this.api, { q: query, limit: 25, scope: this.scope() });
      if (seq !== this.refReqSeq) return;
      if (res) {
        this.activeRefFilter.set(res.activeFilter);
        this.refItems.set(res.items);
        this.refSelectedIdx.set(0);
        this.refLoadedQuery = query;
        if (this.acceptOnLoad && this.refPickerOpen() && this.refPendingQuery === query) {
          this.acceptOnLoad = false;
          if (res.items.length > 0) {
            this.acceptReference(res.items[0]);
          }
        }
      }
    } catch {
      if (seq === this.refReqSeq) {
        this.refItems.set([]);
        this.refLoadedQuery = query;
        this.acceptOnLoad = false;
      }
    } finally {
      if (seq === this.refReqSeq) this.refLoading.set(false);
    }
  }
}

import {
  AfterViewInit,
  CSP_NONCE,
  Component,
  DestroyRef,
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
import { CompletionContext, CompletionResult, autocompletion } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { EditorSelection, EditorState, Extension, Prec, RangeSetBuilder, StateEffect, StateField } from '@codemirror/state';
import { Decoration, DecorationSet, EditorView, WidgetType, keymap, placeholder as cmPlaceholder } from '@codemirror/view';
import { GFM } from '@lezer/markdown';
import { ApiService } from '../core/api.service';
import { CiteModalService } from '../core/cite-modal.service';
import { cleanWikilinkLabel, computePrefixLinesChanges, computeWrapEdit } from '../core/markdown-ast';
import { compileMathToDom } from '../core/math-renderer';
import { MATH_SYMBOLS, MERMAID_TEMPLATES, MermaidTemplate } from '../core/math-symbols';
import { getCspNonce, renderMermaidToSafeSvg, serializeCleanSvg } from '../core/mermaid-sanitizer';
import { ThemeService } from '../core/theme.service';
import { MathSymbolPickerComponent } from './math-symbol-picker.component';
import { SafeMathComponent } from './safe-math.component';

export interface ReferenceSuggestion {
  kind: string;
  id: string;
  target: string;
  label: string;
  subtitle: string;
  badge: string;
}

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

interface LivePreviewCallbacks {
  isLive: () => boolean;
  getTheme: () => 'dark' | 'light';
  getNonce: () => string;
  onOpenTarget: (target: string) => void;
}

const refreshLiveEffect = StateEffect.define<null>();

class WikilinkWidget extends WidgetType {
  constructor(
    readonly target: string,
    readonly label: string,
    readonly onOpen: (t: string) => void,
  ) {
    super();
  }

  override eq(other: WikilinkWidget): boolean {
    return other.target === this.target && other.label === this.label;
  }

  override toDOM(): HTMLElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cm-lk-cite';
    btn.textContent = this.label;
    btn.title = `Open ${this.label} (${this.target})`;
    btn.addEventListener('mousedown', (ev) => {
      if (ev.altKey) return; // Alt+click lets user edit raw wikilink
      ev.preventDefault();
      ev.stopPropagation();
      this.onOpen(this.target);
    });
    return btn;
  }

  override ignoreEvent(ev: Event): boolean {
    if (ev instanceof MouseEvent && ev.altKey) return false;
    return ev.type === 'mousedown' || ev.type === 'click';
  }
}

class TaskCheckboxWidget extends WidgetType {
  constructor(readonly checked: boolean, readonly pos: number) {
    super();
  }

  override eq(other: TaskCheckboxWidget): boolean {
    return other.checked === this.checked && other.pos === this.pos;
  }

  override toDOM(view: EditorView): HTMLElement {
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'cm-lk-task';
    cb.checked = this.checked;
    cb.setAttribute('aria-label', 'Toggle task');
    cb.addEventListener('mousedown', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const next = this.checked ? ' ' : 'x';
      view.dispatch({
        changes: { from: this.pos, to: this.pos + 1, insert: next },
      });
    });
    return cb;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

class HrWidget extends WidgetType {
  override eq(): boolean {
    return true;
  }
  override toDOM(): HTMLElement {
    const hr = document.createElement('hr');
    hr.className = 'cm-lk-hr';
    return hr;
  }
}

class MathWidget extends WidgetType {
  constructor(
    readonly tex: string,
    readonly displayMode: boolean,
    readonly rangeFrom: number,
  ) {
    super();
  }

  override eq(other: MathWidget): boolean {
    return other.tex === this.tex && other.displayMode === this.displayMode;
  }

  override toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement(this.displayMode ? 'div' : 'span');
    wrap.className = this.displayMode ? 'cm-lk-math-block' : 'cm-lk-math-inline';
    wrap.title = 'Click to edit LaTeX';
    const res = compileMathToDom(this.tex, this.displayMode);
    if (res.node) {
      wrap.appendChild(res.node);
    } else {
      const err = document.createElement('span');
      err.className = 'cm-lk-math-err';
      err.textContent = res.error ? `${this.tex} (${res.error})` : this.tex;
      wrap.appendChild(err);
    }
    wrap.addEventListener('mousedown', (ev) => {
      ev.preventDefault();
      let basePos = this.rangeFrom;
      try {
        basePos = view.posAtDOM(wrap);
      } catch {
        // Fallback to rangeFrom if node is detached
      }
      const targetPos = basePos + (this.displayMode ? 2 : 1);
      view.dispatch({ selection: EditorSelection.cursor(Math.max(0, Math.min(targetPos, view.state.doc.length))) });
      view.focus();
    });
    return wrap;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

class MermaidBlockWidget extends WidgetType {
  constructor(
    readonly code: string,
    readonly rangeFrom: number,
    readonly theme: 'dark' | 'light',
    readonly nonce: string,
  ) {
    super();
  }

  override eq(other: MermaidBlockWidget): boolean {
    return other.code === this.code && other.theme === this.theme;
  }

  override toDOM(view: EditorView): HTMLElement {
    const card = document.createElement('div');
    card.className = 'cm-lk-mermaid';

    const head = document.createElement('div');
    head.className = 'cm-lk-mermaid-head';
    const lbl = document.createElement('span');
    lbl.className = 'mono';
    lbl.textContent = 'mermaid';
    const actions = document.createElement('div');
    actions.className = 'cm-lk-mermaid-actions';

    const jumpToEdit = () => {
      let basePos = this.rangeFrom;
      try {
        basePos = view.posAtDOM(card);
      } catch {
        // Fallback to rangeFrom if node is detached
      }
      const pos = Math.max(0, Math.min(basePos + 4, view.state.doc.length));
      view.dispatch({ selection: EditorSelection.cursor(pos) });
      view.focus();
    };

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'ghost sm';
    editBtn.textContent = 'Edit';
    editBtn.addEventListener('mousedown', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      jumpToEdit();
    });

    const svgBtn = document.createElement('button');
    svgBtn.type = 'button';
    svgBtn.className = 'ghost sm';
    svgBtn.textContent = 'SVG';
    svgBtn.disabled = true;

    actions.appendChild(editBtn);
    actions.appendChild(svgBtn);
    head.appendChild(lbl);
    head.appendChild(actions);

    const body = document.createElement('div');
    body.className = 'cm-lk-mermaid-body';
    body.textContent = 'Rendering diagram…';
    body.addEventListener('mousedown', (ev) => {
      ev.preventDefault();
      jumpToEdit();
    });

    card.appendChild(head);
    card.appendChild(body);

    void renderMermaidToSafeSvg(this.code, this.theme, document, this.nonce).then((res) => {
      if (!card.isConnected) return;
      body.replaceChildren();
      if (res.svg) {
        body.appendChild(res.svg);
        svgBtn.disabled = false;
        svgBtn.addEventListener('mousedown', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          if (!res.svg) return;
          const xml = serializeCleanSvg(res.svg);
          const blob = new Blob([xml], { type: 'image/svg+xml;charset=utf-8' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = 'diagram.svg';
          a.click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        });
      } else {
        const err = document.createElement('pre');
        err.className = 'cm-lk-mermaid-err mono';
        err.textContent = res.error || 'Mermaid render error';
        body.appendChild(err);
      }
    });

    return card;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

interface DecoEntry {
  from: number;
  to: number;
  deco: Decoration;
  isReplace?: boolean;
}

function selectionTouches(state: EditorState, from: number, to: number): boolean {
  for (const r of state.selection.ranges) {
    if (r.from <= to && r.to >= from) return true;
  }
  return false;
}

function buildLiveDecorations(state: EditorState, cb: LivePreviewCallbacks): DecorationSet {
  if (!cb.isLive()) return Decoration.none;

  const doc = state.doc;
  const entries: DecoEntry[] = [];
  const lineCount = doc.lines;
  const theme = cb.getTheme();
  const nonce = cb.getNonce();

  let i = 1;
  while (i <= lineCount) {
    const line = doc.line(i);
    const txt = line.text;

    // 1. Fenced code / Mermaid blocks
    const fenceM = txt.match(/^```(.*)$/);
    if (fenceM) {
      const lang = fenceM[1].trim().toLowerCase();
      let endLine = i + 1;
      const bodyLines: string[] = [];
      while (endLine <= lineCount && !doc.line(endLine).text.startsWith('```')) {
        bodyLines.push(doc.line(endLine).text);
        endLine++;
      }
      const closeLine = endLine <= lineCount ? doc.line(endLine) : doc.line(lineCount);
      const blockFrom = line.from;
      const blockTo = closeLine.to;

      if (lang === 'mermaid' && endLine <= lineCount && !selectionTouches(state, blockFrom, blockTo)) {
        entries.push({
          from: blockFrom,
          to: blockTo,
          isReplace: true,
          deco: Decoration.replace({
            widget: new MermaidBlockWidget(bodyLines.join('\n'), blockFrom, theme, nonce),
            block: true,
          }),
        });
      } else {
        for (let k = i; k <= Math.min(endLine, lineCount); k++) {
          entries.push({
            from: doc.line(k).from,
            to: doc.line(k).from,
            deco: Decoration.line({ class: 'cm-lk-codeblock-line' }),
          });
        }
      }
      i = endLine + 1;
      continue;
    }

    // 2. Display math block ($$ ... $$ multi-line or single-line)
    const singleMath = txt.match(/^\s*\$\$(.+)\$\$\s*$/);
    if (singleMath) {
      if (!selectionTouches(state, line.from, line.to)) {
        entries.push({
          from: line.from,
          to: line.to,
          isReplace: true,
          deco: Decoration.replace({
            widget: new MathWidget(singleMath[1].trim(), true, line.from),
            block: true,
          }),
        });
      }
      i++;
      continue;
    }
    if (/^\s*\$\$\s*$/.test(txt)) {
      let endLine = i + 1;
      const buf: string[] = [];
      while (endLine <= lineCount && !/^\s*\$\$\s*$/.test(doc.line(endLine).text)) {
        buf.push(doc.line(endLine).text);
        endLine++;
      }
      if (endLine <= lineCount) {
        const blockFrom = line.from;
        const blockTo = doc.line(endLine).to;
        if (!selectionTouches(state, blockFrom, blockTo)) {
          entries.push({
            from: blockFrom,
            to: blockTo,
            isReplace: true,
            deco: Decoration.replace({
              widget: new MathWidget(buf.join('\n').trim(), true, blockFrom),
              block: true,
            }),
          });
        }
        i = endLine + 1;
        continue;
      }
    }

    // 3. Horizontal rule
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(txt) && !selectionTouches(state, line.from, line.to)) {
      entries.push({
        from: line.from,
        to: line.to,
        isReplace: true,
        deco: Decoration.replace({ widget: new HrWidget() }),
      });
      i++;
      continue;
    }

    const lineTouched = selectionTouches(state, line.from, line.to);

    // 4. Headings
    const hm = txt.match(/^(#{1,6})(\s+)/);
    if (hm) {
      const level = hm[1].length;
      entries.push({
        from: line.from,
        to: line.from,
        deco: Decoration.line({ class: `cm-lk-h cm-lk-h${level}` }),
      });
      if (!lineTouched) {
        entries.push({
          from: line.from,
          to: line.from + hm[0].length,
          isReplace: true,
          deco: Decoration.replace({}),
        });
      }
    }

    // 5. Blockquotes & Obsidian callouts
    const qm = txt.match(/^(>\s?)/);
    if (qm) {
      const calloutM = txt.match(/^>\s?\[!(gap|inference|note|warning)\]/i);
      const cls = calloutM ? `cm-lk-callout cm-lk-callout-${calloutM[1].toLowerCase()}` : 'cm-lk-quote';
      entries.push({
        from: line.from,
        to: line.from,
        deco: Decoration.line({ class: cls }),
      });
      if (!lineTouched) {
        entries.push({
          from: line.from,
          to: line.from + qm[1].length,
          isReplace: true,
          deco: Decoration.replace({}),
        });
      }
    }

    // 6. Task checkboxes (- [ ] or - [x])
    const tm = txt.match(/^(\s*[-*+]\s+)\[([ xX])\](\s+)/);
    if (tm) {
      const boxStart = line.from + tm[1].length;
      const boxEnd = boxStart + 3;
      const checked = tm[2].toLowerCase() === 'x';
      if (checked) {
        entries.push({
          from: line.from,
          to: line.from,
          deco: Decoration.line({ class: 'cm-lk-task-done' }),
        });
      }
      if (!selectionTouches(state, boxStart, boxEnd)) {
        entries.push({
          from: boxStart,
          to: boxEnd,
          isReplace: true,
          deco: Decoration.replace({ widget: new TaskCheckboxWidget(checked, boxStart + 1) }),
        });
      }
    }

    // 7. Inline formatting (wikilinks, inline math, code, bold, strike, italic)
    // Skip leading unordered/task list markers so `* item with *italic*` is not mangled
    const listMarkerM = txt.match(/^(\s*[-*+]\s+(?:\[[ xX]\]\s+)?)/);
    const inlineOffset = listMarkerM ? listMarkerM[1].length : 0;
    const inlineSlice = inlineOffset > 0 ? txt.slice(inlineOffset) : txt;
    const inlineRe =
      /\[\[([a-zA-Z0-9][a-zA-Z0-9._:/^#-]*)(?:\|([^\]]+))?\]\]|`([^`\n]+)`|(?<![\\$])\$(?!\$)(?!\s)((?:\\[^\n]|[^\\\n$])+?)(?<!\s)\$|\*\*([^*\n]+)\*\*|~~([^~\n]+)~~|\*([^*\n]+)\*/g;
    for (const m of inlineSlice.matchAll(inlineRe)) {
      const start = line.from + inlineOffset + (m.index ?? 0);
      const end = start + m[0].length;
      const touched = selectionTouches(state, start, end);

      if (m[1] !== undefined) {
        // Wikilink
        if (!touched) {
          const target = m[1].trim();
          const label = cleanWikilinkLabel(target, m[2]);
          entries.push({
            from: start,
            to: end,
            isReplace: true,
            deco: Decoration.replace({
              widget: new WikilinkWidget(target, label, cb.onOpenTarget),
            }),
          });
        }
      } else if (m[3] !== undefined) {
        // Inline code
        entries.push({ from: start, to: end, deco: Decoration.mark({ class: 'cm-lk-code' }) });
        if (!touched) {
          entries.push({ from: start, to: start + 1, isReplace: true, deco: Decoration.replace({}) });
          entries.push({ from: end - 1, to: end, isReplace: true, deco: Decoration.replace({}) });
        }
      } else if (m[4] !== undefined) {
        // Inline math
        if (!touched) {
          entries.push({
            from: start,
            to: end,
            isReplace: true,
            deco: Decoration.replace({ widget: new MathWidget(m[4], false, start) }),
          });
        } else {
          entries.push({ from: start, to: end, deco: Decoration.mark({ class: 'cm-lk-math-src' }) });
        }
      } else if (m[5] !== undefined) {
        // Bold
        entries.push({ from: start, to: end, deco: Decoration.mark({ class: 'cm-lk-bold' }) });
        if (!touched) {
          entries.push({ from: start, to: start + 2, isReplace: true, deco: Decoration.replace({}) });
          entries.push({ from: end - 2, to: end, isReplace: true, deco: Decoration.replace({}) });
        }
      } else if (m[6] !== undefined) {
        // Strikethrough
        entries.push({ from: start, to: end, deco: Decoration.mark({ class: 'cm-lk-strike' }) });
        if (!touched) {
          entries.push({ from: start, to: start + 2, isReplace: true, deco: Decoration.replace({}) });
          entries.push({ from: end - 2, to: end, isReplace: true, deco: Decoration.replace({}) });
        }
      } else if (m[7] !== undefined) {
        // Italic
        entries.push({ from: start, to: end, deco: Decoration.mark({ class: 'cm-lk-italic' }) });
        if (!touched) {
          entries.push({ from: start, to: start + 1, isReplace: true, deco: Decoration.replace({}) });
          entries.push({ from: end - 1, to: end, isReplace: true, deco: Decoration.replace({}) });
        }
      }
    }

    i++;
  }

  entries.sort((a, b) => a.from - b.from || a.to - b.to);
  const builder = new RangeSetBuilder<Decoration>();
  let replaceEnd = -1;
  for (const e of entries) {
    if (e.isReplace) {
      if (e.from < replaceEnd) continue;
      replaceEnd = e.to;
    } else if (e.from < replaceEnd && e.to <= replaceEnd) {
      continue;
    }
    builder.add(e.from, e.to, e.deco);
  }
  return builder.finish();
}

function getFenceContext(
  doc: EditorState['doc'],
  lineNumber: number,
): { inCodeFence: boolean; mathFenceStart: number } {
  let inCodeFence = false;
  let mathFenceStart = 0;
  for (let k = 1; k <= lineNumber; k++) {
    const t = doc.line(k).text;
    if (!mathFenceStart && t.startsWith('```')) {
      inCodeFence = !inCodeFence;
      if (k === lineNumber) return { inCodeFence: true, mathFenceStart: 0 };
      continue;
    }
    if (inCodeFence) continue;
    if (/^\s*\$\$\s*$/.test(t)) {
      if (mathFenceStart === 0) {
        mathFenceStart = k;
      } else {
        if (k === lineNumber) return { inCodeFence: false, mathFenceStart };
        mathFenceStart = 0;
      }
    }
  }
  return { inCodeFence, mathFenceStart };
}

function findActiveMathContext(state: EditorState): { tex: string; display: boolean } | null {
  const pos = state.selection.main.head;
  const doc = state.doc;
  const line = doc.lineAt(pos);
  const rel = pos - line.from;

  const { inCodeFence, mathFenceStart } = getFenceContext(doc, line.number);
  if (inCodeFence) return null;

  // Check multi-line $$ ... $$ enclosing current line
  if (mathFenceStart > 0) {
    let end = mathFenceStart + 1;
    const buf: string[] = [];
    while (end <= doc.lines && !/^\s*\$\$\s*$/.test(doc.line(end).text)) {
      buf.push(doc.line(end).text);
      end++;
    }
    if (end <= doc.lines && line.number <= end) {
      return { tex: buf.join('\n').trim(), display: true };
    }
    return null;
  }

  // Check inline $...$ on current line
  const re = /(?<![\\$])\$(?!\$)(?!\s)((?:\\[^\n]|[^\\\n$])+?)(?<!\s)\$/g;
  for (const m of line.text.matchAll(re)) {
    const s = m.index ?? 0;
    const e = s + m[0].length;
    if (rel >= s && rel <= e) {
      return { tex: m[1], display: false };
    }
  }
  // Check single-line $$...$$
  const single = line.text.match(/^\s*\$\$(.+)\$\$\s*$/);
  if (single) {
    return { tex: single[1].trim(), display: true };
  }
  return null;
}

function isCursorInsideMath(state: EditorState): boolean {
  const pos = state.selection.main.head;
  const doc = state.doc;
  const line = doc.lineAt(pos);
  const { inCodeFence, mathFenceStart } = getFenceContext(doc, line.number);
  if (inCodeFence) return false;
  if (mathFenceStart > 0) return true;
  if (findActiveMathContext(state)) return true;
  const before = line.text.slice(0, pos - line.from);
  const doubleDollars = (before.match(/(?<!\\)\$\$/g) ?? []).length;
  if (doubleDollars % 2 === 1) return true;
  const singleBefore = before.replace(/(?<!\\)\$\$/g, '');
  const dollars = (singleBefore.match(/(?<!\\)\$/g) ?? []).length;
  return dollars % 2 === 1;
}

function latexCompletionSource(ctx: CompletionContext): CompletionResult | null {
  if (!isCursorInsideMath(ctx.state)) return null;
  const word = ctx.matchBefore(/\\[a-zA-Z]*/);
  if (!word) return null;
  if (word.from === word.to && !ctx.explicit) return null;
  const q = word.text.slice(1).toLowerCase();
  const options = MATH_SYMBOLS.filter((s) => s.tex.startsWith('\\'))
    .filter((s) => !q || s.tex.toLowerCase().includes(q) || s.name.toLowerCase().includes(q))
    .slice(0, 30)
    .map((s) => ({
      label: s.tex.split('\n')[0],
      detail: `${s.glyph} ${s.name}`,
      apply: s.tex,
    }));
  if (options.length === 0) return null;
  return {
    from: word.from,
    options,
    validFor: /^\\[a-zA-Z]*$/,
  };
}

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
        </div>

        <span class="tb-sep" aria-hidden="true"></span>

        <div class="tb-group">
          <button
            type="button"
            class="ghost sm"
            (mousedown)="$event.preventDefault()"
            (click)="triggerLinkPicker()"
            title="Insert reference to source, note, RQ, finding, claim, collection, review, or viz (Cmd/Ctrl+K or type [[)"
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
                <span class="ref-hint-title">Filter by type</span>
              </div>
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
    .mmd-menu-wrap { position: relative; }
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
  private readonly theme = inject(ThemeService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly injectedNonce = inject(CSP_NONCE, { optional: true });
  private readonly hostEl = inject(ElementRef<HTMLElement>);

  readonly value = input<string>('');
  readonly docKey = input<string>('');
  readonly mode = input<'live' | 'source'>('live');
  private readonly placeholderText =
    'Write in Markdown… Type [[ to link sources, notes, RQs, claims, collections, reviews, or viz (filter with e.g. collection:). Use $…$ for math or ```mermaid for diagrams.';

  readonly valueChange = output<string>();
  readonly blurSave = output<void>();
  readonly manualSave = output<void>();

  readonly mermaidTemplates = MERMAID_TEMPLATES;
  readonly filterPrefixes = FILTER_PREFIXES;
  readonly mermaidMenuOpen = signal(false);
  readonly symbolPickerOpen = signal(false);
  readonly activeMath = signal<{ tex: string; display: boolean } | null>(null);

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

  private readonly systemDark = signal<boolean>(
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)').matches
      : false,
  );

  private readonly effectiveTheme = computed<'dark' | 'light'>(() => {
    const m = this.theme.mode();
    if (m === 'dark') return 'dark';
    if (m === 'light') return 'light';
    return this.systemDark() ? 'dark' : 'light';
  });

  constructor() {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      const mql = window.matchMedia('(prefers-color-scheme: dark)');
      this.systemDark.set(mql.matches);
      const onChange = (ev: MediaQueryListEvent): void => this.systemDark.set(ev.matches);
      if (typeof mql.addEventListener === 'function') {
        mql.addEventListener('change', onChange);
        this.destroyRef.onDestroy(() => mql.removeEventListener('change', onChange));
      }
    }

    effect(() => {
      const incoming = this.value();
      const key = this.docKey();
      if (!this.view) return;
      if (key !== this.loadedDocKey) {
        this.loadedDocKey = key;
        this.closeRefPicker();
        this.mermaidMenuOpen.set(false);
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
      onOpenTarget: (target) => this.citeModal.openTarget(target),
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
      cmPlaceholder(this.placeholderText),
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
    if (this.refPickerOpen() && !this.hostEl.nativeElement.contains(target)) {
      this.closeRefPicker();
    }
  }

  @HostListener('document:keydown.escape')
  onDocEscape(): void {
    if (this.mermaidMenuOpen()) {
      this.mermaidMenuOpen.set(false);
    }
  }

  onRefRowMouseMove(idx: number): void {
    if (this.refSelectedIdx() !== idx) {
      this.refSelectedIdx.set(idx);
    }
  }

  toggleMermaidMenu(ev: Event): void {
    ev.stopPropagation();
    this.mermaidMenuOpen.update((v) => !v);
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
      const res = await this.api.client.GET('/api/references/suggest', {
        params: { query: { q: query, limit: 25 } },
      });
      if (seq !== this.refReqSeq) return;
      if (res.data) {
        const data = res.data as Record<string, unknown>;
        const items = (data['items'] as ReferenceSuggestion[] | undefined) ?? [];
        this.activeRefFilter.set(data['active_filter'] ? String(data['active_filter']) : null);
        this.refItems.set(items);
        this.refSelectedIdx.set(0);
        this.refLoadedQuery = query;
        if (this.acceptOnLoad && this.refPickerOpen() && this.refPendingQuery === query) {
          this.acceptOnLoad = false;
          if (items.length > 0) {
            this.acceptReference(items[0]);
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

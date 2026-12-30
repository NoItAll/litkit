/**
 * Pure CodeMirror 6 Live-Preview widgets, decoration builder, fence/math scanners,
 * and LaTeX symbol autocompletion source for the Litkit Markdown note editor.
 */
import type { CompletionContext, CompletionResult } from '@codemirror/autocomplete';
import { EditorSelection, type EditorState, RangeSetBuilder, StateEffect } from '@codemirror/state';
import { Decoration, type DecorationSet, type EditorView, WidgetType } from '@codemirror/view';
import { cleanWikilinkLabel } from './markdown-ast';
import { compileMathToDom } from './math-renderer';
import { MATH_SYMBOLS } from './math-symbols';
import { downloadCleanSvg, renderMermaidToSafeSvg } from './mermaid-sanitizer';
import {
  type NoteTodoItem,
  type NoteTodoListResponse,
  type TodoBlockConfig,
  type TodoDeadlineFilter,
  formatDeadlineBadge,
  isValidIsoDate,
  parseTodoBlockConfig,
  serializeTodoBlockConfig,
} from './todo-block';

export interface LivePreviewCallbacks {
  isLive: () => boolean;
  getTheme: () => 'dark' | 'light';
  getNonce: () => string;
  onOpenTarget: (target: string) => void;
  registerTodoRefresher?: (fn: () => void) => () => void;
  fetchTodos?: (cfg: TodoBlockConfig) => Promise<NoteTodoListResponse | null>;
  onToggleTodo?: (item: NoteTodoItem, done: boolean) => Promise<boolean>;
  getTodoScopeOptions?: () => {
    notes: Array<{ slug: string; title: string }>;
    folders: Array<{ id: string; path: string }>;
  };
  onOpenNote?: (slug: string) => void;
}

export const refreshLiveEffect = StateEffect.define<null>();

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
          if (res.svg) downloadCleanSvg(res.svg, 'diagram.svg');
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

class DueDateWidget extends WidgetType {
  constructor(readonly dateStr: string, readonly done: boolean) {
    super();
  }

  override eq(other: DueDateWidget): boolean {
    return other.dateStr === this.dateStr && other.done === this.done;
  }

  override toDOM(): HTMLElement {
    const span = document.createElement('span');
    const info = formatDeadlineBadge(this.dateStr, null, this.done);
    span.className = 'cm-lk-due';
    span.dataset['tone'] = info?.tone || 'normal';
    span.textContent = `📅 ${info?.label || this.dateStr}`;
    return span;
  }
}

class TodoBlockWidget extends WidgetType {
  private destroyed = false;
  private unregisterRefresh: (() => void) | null = null;
  private reqSeq = 0;

  constructor(
    readonly rawConfig: string,
    readonly blockFrom: number,
    readonly innerFrom: number,
    readonly innerTo: number,
    readonly cb: LivePreviewCallbacks,
  ) {
    super();
  }

  override eq(other: TodoBlockWidget): boolean {
    return other.rawConfig === this.rawConfig;
  }

  private resolveLiveRange(view: EditorView, card: HTMLElement): { blockFrom: number; innerFrom: number; innerTo: number } {
    const doc = view.state.doc;
    try {
      const domPos = view.posAtDOM(card);
      const openLine = doc.lineAt(Math.max(0, Math.min(domPos, doc.length)));
      if (/^\s*```todo\s*$/i.test(openLine.text)) {
        const innerFrom = Math.min(openLine.to + 1, doc.length);
        for (let ln = openLine.number + 1; ln <= doc.lines; ln++) {
          const cur = doc.line(ln);
          if (/^\s*```\s*$/.test(cur.text)) {
            return { blockFrom: openLine.from, innerFrom, innerTo: Math.max(innerFrom, cur.from) };
          }
        }
      }
    } catch {
      // Fallback to construction-time offsets
    }
    return { blockFrom: this.blockFrom, innerFrom: this.innerFrom, innerTo: this.innerTo };
  }

  override destroy(): void {
    this.destroyed = true;
    this.unregisterRefresh?.();
    this.unregisterRefresh = null;
  }

  override toDOM(view: EditorView): HTMLElement {
    const cfg = parseTodoBlockConfig(this.rawConfig);
    const card = document.createElement('div');
    card.className = 'cm-lk-todo';

    const updateConfig = (next: TodoBlockConfig) => {
      const serialized = serializeTodoBlockConfig(next);
      const docLen = view.state.doc.length;
      const range = this.resolveLiveRange(view, card);
      const from = Math.max(0, Math.min(range.innerFrom, docLen));
      const to = Math.max(from, Math.min(range.innerTo, docLen));
      const insert = serialized ? `${serialized}\n` : '';
      view.dispatch({ changes: { from, to, insert } });
    };

    const head = document.createElement('div');
    head.className = 'cm-lk-todo-head';
    const left = document.createElement('div');
    left.className = 'cm-lk-todo-head-left';
    const title = document.createElement('span');
    title.className = 'cm-lk-todo-title';
    title.textContent = 'TODOs';
    const count = document.createElement('span');
    count.className = 'cm-lk-todo-count mono';
    count.textContent = '…';
    left.append(title, count);

    const right = document.createElement('div');
    right.className = 'cm-lk-todo-head-right';
    const doneLbl = document.createElement('label');
    doneLbl.className = 'cm-lk-todo-done-toggle';
    const doneCb = document.createElement('input');
    doneCb.type = 'checkbox';
    doneCb.checked = cfg.done;
    doneCb.addEventListener('change', (ev) => {
      ev.stopPropagation();
      updateConfig({ ...cfg, done: doneCb.checked });
    });
    const doneTxt = document.createElement('span');
    doneTxt.textContent = 'Show done';
    doneLbl.append(doneCb, doneTxt);

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'ghost sm';
    editBtn.textContent = 'Edit';
    editBtn.addEventListener('mousedown', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const range = this.resolveLiveRange(view, card);
      const pos = Math.max(0, Math.min(range.blockFrom + 4, view.state.doc.length));
      view.dispatch({ selection: EditorSelection.cursor(pos) });
      view.focus();
    });

    right.append(doneLbl, editBtn);
    head.append(left, right);

    const filters = document.createElement('div');
    filters.className = 'cm-lk-todo-filters';
    const filterRow = document.createElement('div');
    filterRow.className = 'cm-lk-todo-filter-row';

    const dlSelect = document.createElement('select');
    dlSelect.className = 'cm-lk-todo-select';
    dlSelect.setAttribute('aria-label', 'Filter TODOs by deadline');
    const dlOptions: Array<[TodoDeadlineFilter, string]> = [
      ['all', 'All deadlines'],
      ['upcoming', 'Overdue & upcoming'],
      ['overdue', 'Overdue only'],
      ['today', 'Due today'],
      ['has_deadline', 'With deadline'],
      ['no_deadline', 'No deadline'],
      ['range', 'Date range…'],
    ];
    for (const [val, label] of dlOptions) {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = label;
      if (cfg.deadline === val) opt.selected = true;
      dlSelect.appendChild(opt);
    }
    dlSelect.addEventListener('change', (ev) => {
      ev.stopPropagation();
      updateConfig({ ...cfg, deadline: dlSelect.value as TodoDeadlineFilter });
    });
    filterRow.appendChild(dlSelect);

    let daysInput: HTMLInputElement | null = null;
    if (cfg.deadline === 'upcoming') {
      const wrap = document.createElement('label');
      wrap.className = 'cm-lk-todo-days-wrap';
      const s1 = document.createElement('span');
      s1.className = 'muted';
      s1.textContent = 'Next';
      daysInput = document.createElement('input');
      daysInput.type = 'number';
      daysInput.className = 'cm-lk-todo-days-in';
      daysInput.min = '0';
      daysInput.max = '365';
      daysInput.setAttribute('aria-label', 'Upcoming days window');
      daysInput.value = cfg.days !== null ? String(cfg.days) : '4';
      daysInput.addEventListener('change', (ev) => {
        ev.stopPropagation();
        const n = Number.parseInt(daysInput!.value, 10);
        if (Number.isFinite(n) && n >= 0 && n <= 365) {
          updateConfig({ ...cfg, days: n });
        }
      });
      const s2 = document.createElement('span');
      s2.className = 'muted';
      s2.textContent = 'days';
      wrap.append(s1, daysInput, s2);
      filterRow.appendChild(wrap);
    }

    if (cfg.deadline === 'range') {
      const fromIn = document.createElement('input');
      fromIn.type = 'date';
      fromIn.className = 'cm-lk-todo-date-in';
      fromIn.setAttribute('aria-label', 'Deadline from');
      fromIn.value = cfg.from;
      fromIn.addEventListener('change', (ev) => {
        ev.stopPropagation();
        updateConfig({ ...cfg, from: fromIn.value });
      });
      const dash = document.createElement('span');
      dash.className = 'muted';
      dash.textContent = '–';
      const toIn = document.createElement('input');
      toIn.type = 'date';
      toIn.className = 'cm-lk-todo-date-in';
      toIn.setAttribute('aria-label', 'Deadline to');
      toIn.value = cfg.to;
      toIn.addEventListener('change', (ev) => {
        ev.stopPropagation();
        updateConfig({ ...cfg, to: toIn.value });
      });
      filterRow.append(fromIn, dash, toIn);
    }

    const scopeOpts = this.cb.getTodoScopeOptions?.() ?? { notes: [], folders: [] };
    const scopeSelect = document.createElement('select');
    scopeSelect.className = 'cm-lk-todo-select';
    scopeSelect.setAttribute('aria-label', 'Add note or folder filter');
    const phOpt = document.createElement('option');
    phOpt.value = '';
    phOpt.textContent = '+ Filter file / folder…';
    scopeSelect.appendChild(phOpt);

    const availFolders = scopeOpts.folders.filter((f) => !cfg.folders.includes(f.path) && !cfg.folders.includes(f.id));
    if (availFolders.length > 0) {
      const og = document.createElement('optgroup');
      og.label = 'Folders';
      for (const f of availFolders) {
        const opt = document.createElement('option');
        opt.value = `folder:${f.path}`;
        opt.textContent = `📁 ${f.path}`;
        og.appendChild(opt);
      }
      scopeSelect.appendChild(og);
    }
    const availNotes = scopeOpts.notes.filter((n) => !cfg.files.includes(n.slug));
    if (availNotes.length > 0) {
      const og = document.createElement('optgroup');
      og.label = 'Notes';
      for (const n of availNotes) {
        const opt = document.createElement('option');
        opt.value = `file:${n.slug}`;
        opt.textContent = `📄 ${n.title || n.slug}`;
        og.appendChild(opt);
      }
      scopeSelect.appendChild(og);
    }
    scopeSelect.addEventListener('change', (ev) => {
      ev.stopPropagation();
      const val = scopeSelect.value;
      scopeSelect.value = '';
      if (val.startsWith('folder:')) {
        const fp = val.slice(7);
        if (fp && !cfg.folders.includes(fp)) updateConfig({ ...cfg, folders: [...cfg.folders, fp] });
      } else if (val.startsWith('file:')) {
        const slug = val.slice(5);
        if (slug && !cfg.files.includes(slug)) updateConfig({ ...cfg, files: [...cfg.files, slug] });
      }
    });
    filterRow.appendChild(scopeSelect);
    filters.appendChild(filterRow);

    if (cfg.files.length > 0 || cfg.folders.length > 0) {
      const chips = document.createElement('div');
      chips.className = 'cm-lk-todo-chips';
      for (const fp of cfg.folders) {
        const chip = document.createElement('span');
        chip.className = 'cm-lk-todo-chip';
        chip.textContent = `📁 ${fp}`;
        const x = document.createElement('button');
        x.type = 'button';
        x.className = 'cm-lk-todo-chip-x';
        x.textContent = '×';
        x.setAttribute('aria-label', 'Remove folder filter');
        x.addEventListener('mousedown', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          updateConfig({ ...cfg, folders: cfg.folders.filter((f) => f !== fp) });
        });
        chip.appendChild(x);
        chips.appendChild(chip);
      }
      for (const slug of cfg.files) {
        const chip = document.createElement('span');
        chip.className = 'cm-lk-todo-chip';
        const matchNote = scopeOpts.notes.find((n) => n.slug === slug);
        chip.textContent = `📄 ${matchNote?.title || slug}`;
        const x = document.createElement('button');
        x.type = 'button';
        x.className = 'cm-lk-todo-chip-x';
        x.textContent = '×';
        x.setAttribute('aria-label', 'Remove note filter');
        x.addEventListener('mousedown', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          updateConfig({ ...cfg, files: cfg.files.filter((f) => f !== slug) });
        });
        chip.appendChild(x);
        chips.appendChild(chip);
      }
      const clr = document.createElement('button');
      clr.type = 'button';
      clr.className = 'ghost sm cm-lk-todo-clear';
      clr.textContent = 'All files';
      clr.addEventListener('mousedown', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        updateConfig({ ...cfg, files: [], folders: [] });
      });
      chips.appendChild(clr);
      filters.appendChild(chips);
    }

    const body = document.createElement('div');
    body.className = 'cm-lk-todo-body';
    const loadingEl = document.createElement('div');
    loadingEl.className = 'cm-lk-todo-empty muted';
    loadingEl.textContent = 'Loading TODOs…';
    body.appendChild(loadingEl);

    card.append(head, filters, body);

    const renderList = (res: NoteTodoListResponse | null) => {
      if (this.destroyed) return;
      body.replaceChildren();
      if (!res) {
        count.textContent = '!';
        const err = document.createElement('div');
        err.className = 'cm-lk-todo-empty cm-lk-todo-err';
        err.textContent = 'Could not load TODO items.';
        body.appendChild(err);
        return;
      }
      if (daysInput && cfg.days === null) {
        daysInput.value = String(res.upcoming_days);
      }
      count.textContent = String(res.items.length);
      if (res.items.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'cm-lk-todo-empty muted';
        empty.textContent = 'No matching TODO items. Add tasks in notes with "- [ ] Task @due(YYYY-MM-DD)".';
        body.appendChild(empty);
        return;
      }
      const ul = document.createElement('ul');
      ul.className = 'cm-lk-todo-list';
      for (const item of res.items) {
        const li = document.createElement('li');
        li.className = item.done ? 'cm-lk-todo-row done' : 'cm-lk-todo-row';
        const cbEl = document.createElement('input');
        cbEl.type = 'checkbox';
        cbEl.className = 'cm-lk-todo-cb';
        cbEl.checked = item.done;
        cbEl.setAttribute('aria-label', `Toggle TODO: ${item.text}`);
        cbEl.addEventListener('change', (ev) => {
          ev.stopPropagation();
          if (!this.cb.onToggleTodo) return;
          cbEl.disabled = true;
          void this.cb.onToggleTodo(item, cbEl.checked).then((ok) => {
            if (this.destroyed) return;
            if (!ok) {
              cbEl.checked = item.done;
              cbEl.disabled = false;
              return;
            }
            refreshInPlace();
          });
        });

        const textSpan = document.createElement('span');
        textSpan.className = 'cm-lk-todo-text';
        textSpan.textContent = item.text;
        li.append(cbEl, textSpan);

        const badge = formatDeadlineBadge(item.deadline, item.due_in_days, item.done);
        if (badge) {
          const bSpan = document.createElement('span');
          bSpan.className = 'cm-lk-due';
          bSpan.dataset['tone'] = badge.tone;
          bSpan.textContent = badge.label;
          li.appendChild(bSpan);
        }

        const fileBtn = document.createElement('button');
        fileBtn.type = 'button';
        fileBtn.className = 'cm-lk-todo-file';
        fileBtn.textContent = item.note_title;
        fileBtn.title = `Open note: ${item.note_title}`;
        fileBtn.addEventListener('mousedown', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          this.cb.onOpenNote?.(item.note_slug);
        });
        li.appendChild(fileBtn);
        ul.appendChild(li);
      }
      body.appendChild(ul);
    };

    const refreshInPlace = () => {
      if (this.destroyed || !this.cb.fetchTodos) return;
      const seq = ++this.reqSeq;
      void this.cb.fetchTodos(cfg).then((res) => {
        if (!this.destroyed && seq === this.reqSeq) {
          renderList(res);
        }
      });
    };

    if (this.cb.fetchTodos) {
      refreshInPlace();
      this.unregisterRefresh = this.cb.registerTodoRefresher?.(refreshInPlace) ?? null;
    } else {
      count.textContent = '0';
      body.replaceChildren();
    }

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

export function buildLiveDecorations(state: EditorState, cb: LivePreviewCallbacks): DecorationSet {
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
      } else if ((lang === 'todo' || lang === 'todos') && endLine <= lineCount && !selectionTouches(state, blockFrom, blockTo)) {
        const innerFrom = line.to + 1;
        const innerTo = closeLine.from;
        entries.push({
          from: blockFrom,
          to: blockTo,
          isReplace: true,
          deco: Decoration.replace({
            widget: new TodoBlockWidget(
              bodyLines.join('\n'),
              blockFrom,
              innerFrom,
              innerTo,
              cb,
            ),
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

    // 5. Blockquotes & Markdown callouts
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
    let taskDone = false;
    if (tm) {
      const boxStart = line.from + tm[1].length;
      const boxEnd = boxStart + 3;
      const checked = tm[2].toLowerCase() === 'x';
      taskDone = checked;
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

    // 7. Inline formatting (wikilinks, inline math, code, bold, strike, italic, @due/due:)
    const listMarkerM = txt.match(/^(\s*[-*+]\s+(?:\[[ xX]\]\s+)?)/);
    const inlineOffset = listMarkerM ? listMarkerM[1].length : 0;
    const inlineSlice = inlineOffset > 0 ? txt.slice(inlineOffset) : txt;
    const inlineRe =
      /\[\[([a-zA-Z0-9][a-zA-Z0-9._:/^#-]*)(?:\|([^\]]+))?\]\]|`([^`\n]+)`|(?<![\\$])\$(?!\$)(?!\s)((?:\\[^\n]|[^\\\n$])+?)(?<!\s)\$|\*\*([^*\n]+)\*\*|~~([^~\n]+)~~|\*([^*\n]+)\*|@due\(\s*(\d{4}-\d{2}-\d{2})\s*\)|(?:(?<=^)|(?<=\s))due:(\d{4}-\d{2}-\d{2})(?=$|\s|[,.;:!?)\]])/gi;
    for (const m of inlineSlice.matchAll(inlineRe)) {
      const start = line.from + inlineOffset + (m.index ?? 0);
      const end = start + m[0].length;
      const touched = selectionTouches(state, start, end);

      if (m[1] !== undefined) {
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
        entries.push({ from: start, to: end, deco: Decoration.mark({ class: 'cm-lk-code' }) });
        if (!touched) {
          entries.push({ from: start, to: start + 1, isReplace: true, deco: Decoration.replace({}) });
          entries.push({ from: end - 1, to: end, isReplace: true, deco: Decoration.replace({}) });
        }
      } else if (m[4] !== undefined) {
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
        entries.push({ from: start, to: end, deco: Decoration.mark({ class: 'cm-lk-bold' }) });
        if (!touched) {
          entries.push({ from: start, to: start + 2, isReplace: true, deco: Decoration.replace({}) });
          entries.push({ from: end - 2, to: end, isReplace: true, deco: Decoration.replace({}) });
        }
      } else if (m[6] !== undefined) {
        entries.push({ from: start, to: end, deco: Decoration.mark({ class: 'cm-lk-strike' }) });
        if (!touched) {
          entries.push({ from: start, to: start + 2, isReplace: true, deco: Decoration.replace({}) });
          entries.push({ from: end - 2, to: end, isReplace: true, deco: Decoration.replace({}) });
        }
      } else if (m[7] !== undefined) {
        entries.push({ from: start, to: end, deco: Decoration.mark({ class: 'cm-lk-italic' }) });
        if (!touched) {
          entries.push({ from: start, to: start + 1, isReplace: true, deco: Decoration.replace({}) });
          entries.push({ from: end - 1, to: end, isReplace: true, deco: Decoration.replace({}) });
        }
      } else if (m[8] !== undefined || m[9] !== undefined) {
        const candidate = (m[8] ?? m[9]).trim();
        if (!touched && isValidIsoDate(candidate)) {
          entries.push({
            from: start,
            to: end,
            isReplace: true,
            deco: Decoration.replace({ widget: new DueDateWidget(candidate, taskDone) }),
          });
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

export function getFenceContext(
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

export function findActiveMathContext(state: EditorState): { tex: string; display: boolean } | null {
  const pos = state.selection.main.head;
  const doc = state.doc;
  const line = doc.lineAt(pos);
  const rel = pos - line.from;

  const { inCodeFence, mathFenceStart } = getFenceContext(doc, line.number);
  if (inCodeFence) return null;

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

  const re = /(?<![\\$])\$(?!\$)(?!\s)((?:\\[^\n]|[^\\\n$])+?)(?<!\s)\$/g;
  for (const m of line.text.matchAll(re)) {
    const s = m.index ?? 0;
    const e = s + m[0].length;
    if (rel >= s && rel <= e) {
      return { tex: m[1], display: false };
    }
  }
  const single = line.text.match(/^\s*\$\$(.+)\$\$\s*$/);
  if (single) {
    return { tex: single[1].trim(), display: true };
  }
  return null;
}

export function isCursorInsideMath(state: EditorState): boolean {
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

export function latexCompletionSource(ctx: CompletionContext): CompletionResult | null {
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

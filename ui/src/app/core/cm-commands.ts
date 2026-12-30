import { EditorSelection } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { isValidIsoDate } from './todo-block';

const DUE_TOKEN_RE = /@due\(\s*\d{4}-\d{2}-\d{2}\s*\)|(?:(?<=^)|(?<=\s))due:\d{4}-\d{2}-\d{2}(?=$|\s|[,.;:!?)\]])/i;
const TASK_LINE_RE = /^(\s*[-*+]\s+\[[ xX]\])(?:\s+(.*))?$/;

/** Pure line edit calculation for inserting or replacing a `@due(YYYY-MM-DD)` token on a Markdown line. */
export function computeDueDateLineEdit(
  lineText: string,
  lineFrom: number,
  isoDate: string,
): { nextLine: string; cursorPos: number } | null {
  const clean = (isoDate || '').trim();
  if (!isValidIsoDate(clean)) return null;
  const token = `@due(${clean})`;
  if (DUE_TOKEN_RE.test(lineText)) {
    const nextLine = lineText.replace(DUE_TOKEN_RE, token);
    return { nextLine, cursorPos: lineFrom + nextLine.length };
  }
  const taskMatch = lineText.match(TASK_LINE_RE);
  if (taskMatch) {
    const marker = taskMatch[1];
    const rest = (taskMatch[2] ?? '').trim();
    if (rest) {
      const nextLine = `${marker} ${rest} ${token}`;
      return { nextLine, cursorPos: lineFrom + nextLine.length };
    }
    const nextLine = `${marker}  ${token}`;
    return { nextLine, cursorPos: lineFrom + marker.length + 1 };
  }
  if (!lineText.trim()) {
    return { nextLine: `- [ ]  ${token}`, cursorPos: lineFrom + 6 };
  }
  const nextLine = `- [ ] ${lineText.trim()} ${token}`;
  return { nextLine, cursorPos: lineFrom + nextLine.length };
}

/** Dispatch a `@due(...)` insertion/replacement on the active line of a CodeMirror EditorView. */
export function applyDueDateCommand(view: EditorView, isoDate: string): boolean {
  const pos = view.state.selection.main.head;
  const line = view.state.doc.lineAt(pos);
  const edit = computeDueDateLineEdit(line.text, line.from, isoDate);
  if (!edit) return false;
  view.dispatch({
    changes: { from: line.from, to: line.to, insert: edit.nextLine },
    selection: EditorSelection.cursor(edit.cursorPos),
  });
  view.focus();
  return true;
}

/** Insert a live ` ```todo ` container block at the current cursor selection in a CodeMirror EditorView. */
export function applyTodoContainerCommand(view: EditorView): void {
  const { from, to } = view.state.selection.main;
  const prefix = from > 0 && view.state.sliceDoc(from - 1, from) !== '\n' ? '\n\n' : '';
  const block = `${prefix}\`\`\`todo\ndeadline: all\ndone: false\n\`\`\`\n`;
  view.dispatch({
    changes: { from, to, insert: block },
    selection: EditorSelection.cursor(from + block.length),
  });
  view.focus();
}

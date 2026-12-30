/**
 * Pure helpers for parsing, serializing, and formatting ```todo container blocks
 * and @due(YYYY-MM-DD) / due:YYYY-MM-DD task deadlines, plus shared TODO toggle runner.
 */
import type { WritableSignal } from '@angular/core';
import type { ApiService } from './api.service';
import type { ToastService } from './toast.service';
import { extractError } from './ui-utils';

export type TodoDeadlineFilter =
  | 'all'
  | 'upcoming'
  | 'overdue'
  | 'today'
  | 'has_deadline'
  | 'no_deadline'
  | 'range';

export interface TodoBlockConfig {
  deadline: TodoDeadlineFilter;
  days: number | null;
  from: string;
  to: string;
  files: string[];
  folders: string[];
  done: boolean;
}

export interface NoteTodoItem {
  note_id: string;
  note_slug: string;
  note_title: string;
  folder_id: string | null;
  folder_path: string;
  line_no: number;
  text: string;
  raw_text: string;
  done: boolean;
  deadline: string | null;
  overdue: boolean;
  due_in_days: number | null;
}

export interface NoteTodoListResponse {
  items: NoteTodoItem[];
  upcoming_days: number;
  effective_days: number;
  today: string;
}

const VALID_DEADLINES = new Set<string>([
  'all',
  'upcoming',
  'overdue',
  'today',
  'has_deadline',
  'no_deadline',
  'range',
]);

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isValidIsoDate(raw: string): boolean {
  const s = (raw || '').trim();
  if (!ISO_DATE_RE.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function localTodayIso(now = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function addDaysIso(offsetDays: number, now = new Date()): string {
  const dt = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offsetDays);
  return localTodayIso(dt);
}

export function defaultTodoBlockConfig(): TodoBlockConfig {
  return {
    deadline: 'all',
    days: null,
    from: '',
    to: '',
    files: [],
    folders: [],
    done: false,
  };
}

function splitCsv(raw: string): string[] {
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const clean = part.trim();
    if (clean && !out.includes(clean)) out.push(clean);
  }
  return out;
}

export function parseTodoBlockConfig(raw: string): TodoBlockConfig {
  const cfg = defaultTodoBlockConfig();
  for (const line of (raw || '').replace(/\r\n/g, '\n').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const colon = trimmed.indexOf(':');
    if (colon < 0) continue;
    const key = trimmed.slice(0, colon).trim().toLowerCase();
    const val = trimmed.slice(colon + 1).trim();
    if (key === 'deadline' || key === 'due') {
      const low = val.toLowerCase();
      if (VALID_DEADLINES.has(low)) {
        cfg.deadline = low as TodoDeadlineFilter;
      }
    } else if (key === 'days') {
      const n = Number.parseInt(val, 10);
      if (Number.isFinite(n) && n >= 0 && n <= 365) {
        cfg.days = n;
      }
    } else if (key === 'from' || key === 'date_from') {
      if (isValidIsoDate(val)) cfg.from = val;
    } else if (key === 'to' || key === 'date_to') {
      if (isValidIsoDate(val)) cfg.to = val;
    } else if (key === 'files' || key === 'notes' || key === 'file') {
      cfg.files = splitCsv(val);
    } else if (key === 'folders' || key === 'folder') {
      cfg.folders = splitCsv(val);
    } else if (key === 'done' || key === 'include_done') {
      const low = val.toLowerCase();
      if (low === 'true' || low === 'yes' || low === '1') cfg.done = true;
      else if (low === 'false' || low === 'no' || low === '0') cfg.done = false;
    }
  }
  return cfg;
}

export function serializeTodoBlockConfig(cfg: TodoBlockConfig): string {
  const lines: string[] = [`deadline: ${cfg.deadline}`];
  if (cfg.deadline === 'upcoming' && cfg.days !== null && Number.isFinite(cfg.days)) {
    lines.push(`days: ${Math.max(0, Math.min(365, Math.round(cfg.days)))}`);
  }
  if (cfg.deadline === 'range') {
    if (cfg.from && isValidIsoDate(cfg.from)) lines.push(`from: ${cfg.from}`);
    if (cfg.to && isValidIsoDate(cfg.to)) lines.push(`to: ${cfg.to}`);
  }
  if (cfg.files.length > 0) {
    lines.push(`files: ${cfg.files.join(', ')}`);
  }
  if (cfg.folders.length > 0) {
    lines.push(`folders: ${cfg.folders.join(', ')}`);
  }
  lines.push(`done: ${cfg.done ? 'true' : 'false'}`);
  return lines.join('\n');
}

export interface DeadlineBadgeInfo {
  label: string;
  tone: 'overdue' | 'soon' | 'normal' | 'done';
}

export function formatDeadlineBadge(
  deadline: string | null,
  dueInDays: number | null,
  done: boolean,
): DeadlineBadgeInfo | null {
  if (!deadline || !isValidIsoDate(deadline)) return null;
  if (done) return { label: deadline, tone: 'done' };
  if (dueInDays === null) {
    const today = localTodayIso();
    const diffMs = Date.parse(`${deadline}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`);
    if (Number.isFinite(diffMs)) {
      dueInDays = Math.round(diffMs / 86_400_000);
    }
  }
  if (dueInDays === null) return { label: deadline, tone: 'normal' };
  if (dueInDays < 0) {
    const late = Math.abs(dueInDays);
    return { label: `Overdue ${late}d · ${deadline}`, tone: 'overdue' };
  }
  if (dueInDays === 0) return { label: `Today · ${deadline}`, tone: 'soon' };
  if (dueInDays === 1) return { label: `Tomorrow · ${deadline}`, tone: 'soon' };
  if (dueInDays <= 4) return { label: `In ${dueInDays}d · ${deadline}`, tone: 'soon' };
  return { label: deadline, tone: 'normal' };
}

/**
 * Replace the Nth ```todo (or ```todos) fenced block body in `markdown` with `nextBody`.
 * Returns the updated markdown, or null if not found.
 */
export function replaceTodoFenceInMarkdown(
  markdown: string,
  blockIndex: number,
  nextBody: string,
): string | null {
  const eol = markdown.includes('\r\n') ? '\r\n' : '\n';
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  let seen = 0;
  let i = 0;
  while (i < lines.length) {
    const fm = lines[i].match(/^([ \t]*)(`{3,}|~{3,})(.*)$/);
    if (fm) {
      const ch = fm[2][0];
      const len = fm[2].length;
      const lang = fm[3].trim().toLowerCase();
      const closeRe = new RegExp(`^[ \\t]*${ch}{${len},}[ \\t]*$`);
      const start = i;
      i++;
      while (i < lines.length && !closeRe.test(lines[i])) i++;
      if (i < lines.length && (lang === 'todo' || lang === 'todos')) {
        if (seen === blockIndex) {
          const newBodyLines = nextBody ? nextBody.split('\n') : [];
          const replaced = [
            ...lines.slice(0, start + 1),
            ...newBodyLines,
            ...lines.slice(i),
          ];
          return replaced.join(eol);
        }
        seen++;
      }
    }
    i++;
  }
  return null;
}

export interface ToggleNoteTodoOptions {
  api: Pick<ApiService, 'client'>;
  toast: Pick<ToastService, 'show'>;
  item: NoteTodoItem;
  done: boolean;
  checkbox?: Pick<HTMLInputElement, 'checked'> | null;
  togglingKey?: WritableSignal<string>;
  beforeToggle?: ((slug: string) => Promise<void>) | null;
  afterToggle?: ((slug: string) => Promise<void>) | null;
  onSuccess?: () => void | Promise<void>;
  successToast?: string;
}

/**
 * Toggle a single Markdown checklist TODO item via the backend endpoint,
 * reverting `checkbox.checked` and toasting on API or network failure.
 */
export async function toggleNoteTodo(opts: ToggleNoteTodoOptions): Promise<boolean> {
  const { api, toast, item, done, checkbox, togglingKey, beforeToggle, afterToggle, onSuccess, successToast } = opts;
  const key = `${item.note_slug}:${item.line_no}`;
  togglingKey?.set(key);
  let toggled = false;
  const revertCheckbox = () => {
    if (checkbox && !toggled) checkbox.checked = item.done;
  };
  try {
    if (beforeToggle) await beforeToggle(item.note_slug);
    const res = await api.client.POST('/api/notes/{ref}/todos/toggle', {
      params: { path: { ref: item.note_slug } },
      body: { line_no: item.line_no, done, expected_text: item.raw_text },
    });
    if (res.error) {
      revertCheckbox();
      toast.show(extractError(res.error, 'Could not update TODO item'), 'error');
      return false;
    }
    toggled = true;
    if (afterToggle) await afterToggle(item.note_slug);
    if (successToast) toast.show(successToast, 'success');
    if (onSuccess) await onSuccess();
    return true;
  } catch (err) {
    revertCheckbox();
    toast.show(extractError(err, 'Could not update TODO item'), 'error');
    return false;
  } finally {
    if (togglingKey && togglingKey() === key) togglingKey.set('');
  }
}

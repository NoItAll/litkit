import { Component, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { ApiService } from '../core/api.service';
import { EventsService, watchEventsTables } from '../core/events.service';
import {
  type NoteTodoItem,
  type TodoBlockConfig,
  type TodoDeadlineFilter,
  formatDeadlineBadge,
  localTodayIso,
  parseTodoBlockConfig,
  serializeTodoBlockConfig,
} from '../core/todo-block';
import { ToastService } from '../core/toast.service';
import { extractError } from '../core/ui-utils';
import { WorkspaceStateService } from '../core/workspace-state.service';

const TODO_SSE_TABLES = new Set(['notes', 'note_folders']);

@Component({
  selector: 'lk-todo-container',
  standalone: true,
  imports: [FormsModule],
  template: `
    <section class="todo-card" aria-label="TODO items">
      <header class="todo-head">
        <div class="todo-head-left">
          <span class="todo-title">TODOs</span>
          <span class="todo-count mono">{{ items().length }}</span>
        </div>
        <div class="todo-head-right">
          <label class="todo-done-toggle">
            <input
              type="checkbox"
              [checked]="config().done"
              (change)="setDone($any($event.target).checked)"
            />
            <span>Show done</span>
          </label>
        </div>
      </header>

      <div class="todo-filters">
        <div class="todo-filter-row">
          <select
            class="todo-select"
            aria-label="Filter TODOs by deadline"
            [ngModel]="config().deadline"
            (ngModelChange)="setDeadline($event)"
            name="todoDeadline"
          >
            <option value="all">All deadlines</option>
            <option value="upcoming">Overdue &amp; upcoming</option>
            <option value="overdue">Overdue only</option>
            <option value="today">Due today</option>
            <option value="has_deadline">With deadline</option>
            <option value="no_deadline">No deadline</option>
            <option value="range">Date range…</option>
          </select>

          @if (config().deadline === 'upcoming') {
            <label class="todo-days-wrap">
              <span class="muted">Next</span>
              <input
                type="number"
                class="todo-days-in"
                min="0"
                max="365"
                aria-label="Upcoming days window"
                [ngModel]="effectiveDays()"
                (ngModelChange)="setDays($event)"
                name="todoDays"
              />
              <span class="muted">days</span>
            </label>
          }

          @if (config().deadline === 'range') {
            <input
              type="date"
              class="todo-date-in"
              aria-label="Deadline from"
              [ngModel]="config().from"
              (ngModelChange)="setRange('from', $event)"
              name="todoFrom"
            />
            <span class="muted">–</span>
            <input
              type="date"
              class="todo-date-in"
              aria-label="Deadline to"
              [ngModel]="config().to"
              (ngModelChange)="setRange('to', $event)"
              name="todoTo"
            />
          }

          <select
            #scopePick
            class="todo-select"
            aria-label="Add note or folder filter"
            (change)="addScopeOption(scopePick.value); scopePick.value = ''"
          >
            <option value="">+ Filter file / folder…</option>
            @if (availableFolders().length > 0) {
              <optgroup label="Folders">
                @for (f of availableFolders(); track f.id) {
                  <option [value]="'folder:' + f.path">📁 {{ f.path }}</option>
                }
              </optgroup>
            }
            @if (availableNotes().length > 0) {
              <optgroup label="Notes">
                @for (n of availableNotes(); track n.slug) {
                  <option [value]="'file:' + n.slug">📄 {{ n.title || n.slug }}</option>
                }
              </optgroup>
            }
          </select>
        </div>

        @if (config().files.length > 0 || config().folders.length > 0) {
          <div class="todo-scope-chips">
            @for (fp of config().folders; track fp) {
              <span class="todo-chip">
                📁 {{ fp }}
                <button type="button" class="chip-x" (click)="removeFolder(fp)" aria-label="Remove folder filter">×</button>
              </span>
            }
            @for (slug of config().files; track slug) {
              <span class="todo-chip">
                📄 {{ noteTitleFor(slug) }}
                <button type="button" class="chip-x" (click)="removeFile(slug)" aria-label="Remove note filter">×</button>
              </span>
            }
            <button type="button" class="ghost sm tiny-clear" (click)="clearScope()">All files</button>
          </div>
        }
      </div>

      @if (error()) {
        <div class="todo-empty todo-err">{{ error() }}</div>
      } @else if (loading() && items().length === 0) {
        <div class="todo-empty muted">Loading TODOs…</div>
      } @else if (items().length === 0) {
        <div class="todo-empty muted">
          No matching TODO items. Define tasks in notes with <code class="mono">- [ ] Task &#64;due(YYYY-MM-DD)</code>.
        </div>
      } @else {
        <ul class="todo-list">
          @for (item of items(); track item.note_slug + ':' + item.line_no) {
            @let badge = deadlineBadge(item);
            <li class="todo-row" [class.done]="item.done">
              <input
                type="checkbox"
                class="todo-cb"
                [checked]="item.done"
                [disabled]="togglingKey() === item.note_slug + ':' + item.line_no"
                [attr.aria-label]="'Toggle TODO: ' + item.text"
                (change)="toggleItem(item, $any($event.target).checked)"
              />
              <span class="todo-text">{{ item.text }}</span>
              @if (badge) {
                <span class="todo-due" [attr.data-tone]="badge.tone">{{ badge.label }}</span>
              }
              <button
                type="button"
                class="todo-file-btn"
                (click)="openNote(item.note_slug)"
                [title]="'Open note: ' + item.note_title"
              >
                {{ item.note_title }}
              </button>
            </li>
          }
        </ul>
      }
    </section>
  `,
  styles: [`
    .todo-card {
      margin: 0.7rem 0;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface-2);
      font-family: var(--font-ui);
      font-size: 0.86rem;
      overflow: hidden;
    }
    .todo-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;
      padding: 0.42rem 0.7rem;
      border-bottom: 1px solid var(--border);
      background: var(--surface);
    }
    .todo-head-left, .todo-head-right { display: inline-flex; align-items: center; gap: 0.45rem; }
    .todo-title { font-weight: 650; font-size: 0.84rem; }
    .todo-count {
      font-size: 0.72rem;
      padding: 0.04rem 0.4rem;
      border-radius: 999px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      color: var(--muted);
    }
    .todo-done-toggle {
      display: inline-flex;
      align-items: center;
      gap: 0.3rem;
      font-size: 0.76rem;
      color: var(--muted);
      cursor: pointer;
    }
    .todo-filters {
      display: flex;
      flex-direction: column;
      gap: 0.35rem;
      padding: 0.45rem 0.7rem;
      border-bottom: 1px solid var(--border);
    }
    .todo-filter-row {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 0.4rem;
    }
    .todo-select, .todo-date-in {
      min-height: 26px;
      font-size: 0.78rem;
      padding: 0.1rem 0.4rem;
      max-width: 190px;
    }
    .todo-days-wrap { display: inline-flex; align-items: center; gap: 0.25rem; font-size: 0.78rem; }
    .todo-days-in { width: 54px; min-height: 26px; font-size: 0.78rem; padding: 0.1rem 0.3rem; }
    .todo-scope-chips { display: flex; flex-wrap: wrap; align-items: center; gap: 0.3rem; }
    .todo-chip {
      display: inline-flex;
      align-items: center;
      gap: 0.25rem;
      font-size: 0.74rem;
      padding: 0.08rem 0.42rem;
      border-radius: 999px;
      background: var(--surface);
      border: 1px solid var(--border);
    }
    .chip-x {
      min-height: 0;
      padding: 0 0.15rem;
      border: 0;
      background: transparent;
      color: var(--muted);
      cursor: pointer;
      font-size: 0.85rem;
      line-height: 1;
    }
    .chip-x:hover { color: var(--danger-fg); }
    .tiny-clear { font-size: 0.72rem; min-height: 22px; padding: 0.05rem 0.35rem; }
    .todo-list { list-style: none; margin: 0; padding: 0.25rem 0.7rem 0.45rem; display: flex; flex-direction: column; gap: 0.28rem; }
    .todo-row {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 0.45rem;
      padding: 0.28rem 0;
      border-bottom: 1px solid var(--border);
    }
    .todo-row:last-child { border-bottom: 0; }
    .todo-row.done .todo-text { text-decoration: line-through; color: var(--muted); }
    .todo-cb { margin: 0; accent-color: var(--accent); cursor: pointer; }
    .todo-text { flex: 1 1 180px; min-width: 0; overflow-wrap: break-word; }
    .todo-due {
      font-size: 0.72rem;
      padding: 0.06rem 0.4rem;
      border-radius: 999px;
      white-space: nowrap;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--muted);
    }
    .todo-due[data-tone='overdue'] { background: var(--danger-bg); color: var(--danger-fg); border-color: transparent; font-weight: 600; }
    .todo-due[data-tone='soon'] { background: var(--warn-bg); color: var(--warn-fg); border-color: transparent; font-weight: 550; }
    .todo-due[data-tone='done'] { opacity: 0.7; }
    .todo-file-btn {
      min-height: 22px;
      padding: 0.06rem 0.42rem;
      font-size: 0.73rem;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--accent);
      cursor: pointer;
      white-space: nowrap;
    }
    .todo-file-btn:hover { background: var(--accent-soft); border-color: var(--accent); }
    .todo-empty { padding: 0.65rem 0.75rem; font-size: 0.8rem; }
    .todo-err { color: var(--danger-fg); }
  `],
})
export class TodoContainerComponent {
  private readonly api = inject(ApiService);
  private readonly events = inject(EventsService);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);
  private readonly ws = inject(WorkspaceStateService);

  readonly rawConfig = input<string>('');
  readonly scope = input<'research' | 'grading'>('research');
  readonly beforeToggle = input<((slug: string) => Promise<void>) | null>(null);
  readonly afterToggle = input<((slug: string) => Promise<void>) | null>(null);
  readonly configChange = output<string>();

  readonly localOverride = signal<TodoBlockConfig | null>(null);
  readonly config = computed<TodoBlockConfig>(() => this.localOverride() ?? parseTodoBlockConfig(this.rawConfig()));

  readonly items = signal<NoteTodoItem[]>([]);
  readonly defaultDays = signal(4);
  readonly loading = signal(false);
  readonly error = signal('');
  readonly togglingKey = signal('');
  readonly allNotes = signal<Array<{ slug: string; title: string }>>([]);
  readonly allFolders = signal<Array<{ id: string; path: string }>>([]);

  readonly effectiveDays = computed(() => this.config().days ?? this.defaultDays());
  readonly availableNotes = computed(() => {
    const picked = new Set(this.config().files);
    return this.allNotes().filter((n) => !picked.has(n.slug));
  });
  readonly availableFolders = computed(() => {
    const picked = new Set(this.config().folders);
    return this.allFolders().filter((f) => !picked.has(f.path) && !picked.has(f.id));
  });

  private loadSeq = 0;
  private metaSeq = 0;

  constructor() {
    effect(() => {
      this.rawConfig();
      untracked(() => this.localOverride.set(null));
    });
    effect(() => {
      const scope = this.scope();
      untracked(() => {
        void this.loadMeta(scope);
      });
    });
    effect(() => {
      const cfg = this.config();
      const scope = this.scope();
      const wsDays = this.ws.settings()?.['todo_upcoming_days'];
      void wsDays;
      untracked(() => {
        void this.loadTodos(cfg, scope);
      });
    });
    watchEventsTables(this.events, TODO_SSE_TABLES, () => {
      const scope = this.scope();
      void this.loadMeta(scope);
      void this.loadTodos(this.config(), scope);
    }, { loadImmediately: false });
  }

  private async loadMeta(scope: 'research' | 'grading' = this.scope()): Promise<void> {
    const seq = ++this.metaSeq;
    try {
      const [nRes, fRes] = await Promise.all([
        this.api.client.GET('/api/notes', { params: { query: { scope } } }),
        this.api.client.GET('/api/note-folders', { params: { query: { scope } } }),
      ]);
      if (seq !== this.metaSeq) return;
      if (Array.isArray(nRes.data)) {
        this.allNotes.set(
          (nRes.data as Record<string, unknown>[]).map((n) => ({
            slug: String(n['slug'] ?? ''),
            title: String(n['title'] || n['slug'] || ''),
          })).filter((n) => n.slug),
        );
      }
      if (Array.isArray(fRes.data)) {
        this.allFolders.set(
          (fRes.data as Record<string, unknown>[]).map((f) => ({
            id: String(f['id'] ?? ''),
            path: String(f['path'] || f['name'] || ''),
          })).filter((f) => f.id && f.path),
        );
      }
    } catch {
      // Non-fatal; picker remains optional
    }
  }

  private async loadTodos(cfg: TodoBlockConfig, scope: 'research' | 'grading' = this.scope()): Promise<void> {
    const seq = ++this.loadSeq;
    this.loading.set(true);
    try {
      const query: Record<string, unknown> = {
        deadline: cfg.deadline,
        include_done: cfg.done,
        today: localTodayIso(),
        scope,
      };
      if (cfg.deadline === 'upcoming' && cfg.days !== null) {
        query['days'] = cfg.days;
      }
      if (cfg.deadline === 'range') {
        if (cfg.from) query['date_from'] = cfg.from;
        if (cfg.to) query['date_to'] = cfg.to;
      }
      if (cfg.files.length > 0) query['notes'] = cfg.files;
      if (cfg.folders.length > 0) query['folders'] = cfg.folders;

      const res = await this.api.client.GET('/api/note-todos', {
        params: { query: query as never },
      });
      if (seq !== this.loadSeq) return;
      if (res.error || !res.data) {
        this.error.set(extractError(res.error, 'Could not load TODO items'));
        return;
      }
      const data = res.data as Record<string, unknown>;
      this.error.set('');
      const rawItems = Array.isArray(data['items']) ? (data['items'] as NoteTodoItem[]) : [];
      this.items.set(rawItems);
      const ud = Number(data['upcoming_days']);
      if (Number.isFinite(ud) && ud >= 0) this.defaultDays.set(ud);
    } catch (err) {
      if (seq !== this.loadSeq) return;
      this.error.set(extractError(err, 'Could not load TODO items'));
    } finally {
      if (seq === this.loadSeq) this.loading.set(false);
    }
  }

  private applyConfig(next: TodoBlockConfig): void {
    this.localOverride.set(next);
    this.configChange.emit(serializeTodoBlockConfig(next));
  }

  setDeadline(dl: TodoDeadlineFilter): void {
    this.applyConfig({ ...this.config(), deadline: dl });
  }

  setDays(raw: unknown): void {
    const n = Number.parseInt(String(raw ?? ''), 10);
    if (!Number.isFinite(n) || n < 0 || n > 365) return;
    this.applyConfig({ ...this.config(), days: n });
  }

  setRange(which: 'from' | 'to', val: string): void {
    this.applyConfig({ ...this.config(), [which]: (val || '').trim() });
  }

  setDone(done: boolean): void {
    this.applyConfig({ ...this.config(), done });
  }

  addScopeOption(token: string): void {
    if (!token) return;
    const cur = this.config();
    if (token.startsWith('folder:')) {
      const fp = token.slice(7);
      if (fp && !cur.folders.includes(fp)) {
        this.applyConfig({ ...cur, folders: [...cur.folders, fp] });
      }
    } else if (token.startsWith('file:')) {
      const slug = token.slice(5);
      if (slug && !cur.files.includes(slug)) {
        this.applyConfig({ ...cur, files: [...cur.files, slug] });
      }
    }
  }

  removeFolder(fp: string): void {
    const cur = this.config();
    this.applyConfig({ ...cur, folders: cur.folders.filter((f) => f !== fp) });
  }

  removeFile(slug: string): void {
    const cur = this.config();
    this.applyConfig({ ...cur, files: cur.files.filter((f) => f !== slug) });
  }

  clearScope(): void {
    const cur = this.config();
    this.applyConfig({ ...cur, files: [], folders: [] });
  }

  noteTitleFor(slug: string): string {
    return this.allNotes().find((n) => n.slug === slug)?.title || slug;
  }

  deadlineBadge(item: NoteTodoItem) {
    return formatDeadlineBadge(item.deadline, item.due_in_days, item.done);
  }

  async toggleItem(item: NoteTodoItem, done: boolean): Promise<void> {
    const key = `${item.note_slug}:${item.line_no}`;
    this.togglingKey.set(key);
    try {
      const pre = this.beforeToggle();
      if (pre) await pre(item.note_slug);
      const res = await this.api.client.POST('/api/notes/{ref}/todos/toggle', {
        params: { path: { ref: item.note_slug } },
        body: { line_no: item.line_no, done, expected_text: item.raw_text },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not update TODO item'), 'error');
        return;
      }
      const post = this.afterToggle();
      if (post) await post(item.note_slug);
      await this.loadTodos(this.config());
    } finally {
      if (this.togglingKey() === key) this.togglingKey.set('');
    }
  }

  openNote(slug: string): void {
    const base = this.scope() === 'grading' ? '/grading/notes' : '/notes';
    void this.router.navigate([base, slug]);
  }
}

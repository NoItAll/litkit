import { Component, computed, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { FocusTrapDirective } from '../core/focus-trap';
import { MATH_CATEGORIES, MATH_SYMBOLS, MathCategory, MathSymbolEntry, filterMathSymbols } from '../core/math-symbols';
import { SafeMathComponent } from './safe-math.component';

const RECENT_KEY = 'litkit-recent-math-symbols';

function loadRecent(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string').slice(0, 16) : [];
  } catch {
    return [];
  }
}

function saveRecent(list: string[]): void {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, 16)));
  } catch {
    // ignore storage errors
  }
}

@Component({
  selector: 'lk-math-symbol-picker',
  standalone: true,
  imports: [FormsModule, SafeMathComponent, FocusTrapDirective],
  template: `
    <div class="picker-backdrop" (click)="closed.emit()">
      <section
        class="picker-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Math symbol finder and formula builder"
        lkFocusTrap
        [trapEscape]="true"
        (escapeClose)="closed.emit()"
        (click)="$event.stopPropagation()"
      >
        <header class="picker-head">
          <div>
            <h2>Math Symbols & Formula Builder</h2>
            <p class="muted head-sub">
              Click any symbol to insert it at the cursor (wraps in <code class="mono">$…$</code> automatically outside math mode), or compose in the builder below.
            </p>
          </div>
          <button type="button" class="ghost sm" (click)="closed.emit()" aria-label="Close symbol picker">✕</button>
        </header>

        <div class="picker-search-bar">
          <input
            type="search"
            [ngModel]="query()"
            (ngModelChange)="query.set($event)"
            name="mathSearch"
            placeholder="Search symbols by name, meaning, or LaTeX (e.g. approx, for all, partial, matrix, normal)…"
            class="grow"
            autofocus
          />
          <label class="mode-toggle">
            <input type="checkbox" [ngModel]="builderMode()" (ngModelChange)="builderMode.set($event)" name="builderMode" />
            <span>Compose in builder</span>
          </label>
        </div>

        <div class="cat-tabs" role="tablist" aria-label="Symbol categories">
          <button
            type="button"
            class="pill"
            [class.active]="category() === 'all'"
            (click)="category.set('all')"
          >
            All ({{ allCount }})
          </button>
          @if (recentEntries().length > 0) {
            <button
              type="button"
              class="pill"
              [class.active]="category() === 'recent'"
              (click)="category.set('recent')"
            >
              Recent ({{ recentEntries().length }})
            </button>
          }
          @for (c of categories; track c.id) {
            <button
              type="button"
              class="pill"
              [class.active]="category() === c.id"
              (click)="category.set(c.id)"
            >
              {{ c.label }}
            </button>
          }
        </div>

        <div class="symbol-grid">
          @if (visibleSymbols().length === 0) {
            <div class="empty-grid muted">No symbols match "{{ query() }}".</div>
          } @else {
            @for (sym of visibleSymbols(); track sym.tex) {
              <button
                type="button"
                class="sym-tile"
                (click)="pickSymbol(sym)"
                [title]="sym.name + ' (' + sym.tex + ')'"
              >
                <span class="sym-glyph">{{ sym.glyph }}</span>
                <span class="sym-name">{{ sym.name }}</span>
                <code class="sym-tex mono">{{ shortTex(sym.tex) }}</code>
              </button>
            }
          }
        </div>

        <footer class="builder-bar">
          <div class="builder-top">
            <span class="builder-lbl">Formula Builder</span>
            <div class="seg" role="group" aria-label="Formula display mode">
              <button type="button" [class.active]="!displayBlock()" (click)="displayBlock.set(false)">Inline ($…$)</button>
              <button type="button" [class.active]="displayBlock()" (click)="displayBlock.set(true)">Block ($$…$$)</button>
            </div>
          </div>

          <div class="builder-inputs">
            <input
              type="text"
              class="mono grow"
              [ngModel]="draftTex()"
              (ngModelChange)="draftTex.set($event)"
              name="draftTex"
              placeholder="Type or click symbols to compose LaTeX, e.g. \sum_{i=1}^n x_i"
              (keydown.enter)="insertBuilderFormula()"
            />
            <button type="button" class="ghost sm" [disabled]="!draftTex().trim()" (click)="draftTex.set('')">Clear</button>
            <button type="button" class="primary sm" [disabled]="!draftTex().trim()" (click)="insertBuilderFormula()">
              Insert Formula
            </button>
          </div>

          @if (draftTex().trim()) {
            <div class="builder-preview">
              <lk-safe-math [tex]="draftTex()" [display]="displayBlock()" />
            </div>
          }
        </footer>
      </section>
    </div>
  `,
  styles: [`
    .picker-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(16, 16, 20, 0.5);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 1.25rem;
      z-index: 92;
    }
    .picker-modal {
      width: min(820px, 96vw);
      max-height: 86vh;
      display: flex;
      flex-direction: column;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      box-shadow: var(--shadow-md);
      overflow: hidden;
    }
    .picker-head {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 0.75rem;
      padding: 0.85rem 1.1rem;
      border-bottom: 1px solid var(--border);
      background: var(--surface-2);
    }
    .picker-head h2 { margin: 0; font-size: 1.02rem; }
    .head-sub { margin: 0.15rem 0 0; font-size: 0.8rem; }
    .picker-search-bar {
      display: flex;
      align-items: center;
      gap: 0.75rem;
      padding: 0.65rem 1.1rem;
      border-bottom: 1px solid var(--border);
      flex-wrap: wrap;
    }
    .mode-toggle {
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      font-size: 0.82rem;
      color: var(--muted);
      cursor: pointer;
      white-space: nowrap;
    }
    .cat-tabs {
      display: flex;
      align-items: center;
      gap: 0.35rem;
      padding: 0.5rem 1.1rem;
      border-bottom: 1px solid var(--border);
      background: var(--bg);
      overflow-x: auto;
      flex-wrap: wrap;
    }
    .symbol-grid {
      flex: 1 1 auto;
      min-height: 180px;
      overflow-y: auto;
      padding: 0.85rem 1.1rem;
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(126px, 1fr));
      gap: 0.45rem;
      align-content: start;
    }
    .empty-grid {
      grid-column: 1 / -1;
      text-align: center;
      padding: 2rem 0.5rem;
    }
    .sym-tile {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 0.18rem;
      padding: 0.5rem 0.35rem;
      min-height: 76px;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface);
      white-space: normal;
      text-align: center;
    }
    .sym-tile:hover {
      background: var(--accent-soft);
      border-color: var(--accent);
    }
    .sym-glyph {
      font-size: 1.25rem;
      line-height: 1.2;
      color: var(--text);
      font-family: var(--font-read);
    }
    .sym-name {
      font-size: 0.72rem;
      color: var(--muted);
      line-height: 1.2;
      max-width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .sym-tex {
      font-size: 0.68rem;
      color: var(--accent);
      max-width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .builder-bar {
      padding: 0.7rem 1.1rem;
      border-top: 1px solid var(--border);
      background: var(--surface-2);
      display: flex;
      flex-direction: column;
      gap: 0.45rem;
    }
    .builder-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;
    }
    .builder-lbl {
      font-size: 0.76rem;
      font-weight: 650;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--muted);
    }
    .builder-inputs {
      display: flex;
      align-items: center;
      gap: 0.45rem;
    }
    .builder-preview {
      padding: 0.45rem 0.75rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface);
      overflow-x: auto;
      text-align: center;
    }
  `],
})
export class MathSymbolPickerComponent {
  readonly symbolSelected = output<{ tex: string; displayBlock: boolean; cursorOffset?: number }>();
  readonly closed = output<void>();

  readonly categories = MATH_CATEGORIES;
  readonly allCount = MATH_SYMBOLS.length;
  readonly query = signal('');
  readonly category = signal<MathCategory | 'all' | 'recent'>('all');
  readonly recent = signal<string[]>(loadRecent());
  readonly builderMode = signal(false);
  readonly displayBlock = signal(false);
  readonly draftTex = signal('');

  readonly recentEntries = computed<MathSymbolEntry[]>(() => {
    const byTex = new Map(MATH_SYMBOLS.map((s) => [s.tex, s]));
    return this.recent()
      .map((t) => byTex.get(t))
      .filter((x): x is MathSymbolEntry => Boolean(x));
  });

  readonly visibleSymbols = computed<MathSymbolEntry[]>(() => {
    const cat = this.category();
    const q = this.query();
    if (cat === 'recent') {
      const qLow = q.trim().toLowerCase();
      if (!qLow) return this.recentEntries();
      return this.recentEntries().filter((s) =>
        `${s.name} ${s.tex} ${s.glyph} ${s.keywords}`.toLowerCase().includes(qLow),
      );
    }
    return filterMathSymbols(q, cat);
  });

  shortTex(tex: string): string {
    const first = tex.split('\n')[0];
    return first.length > 20 ? first.slice(0, 19) + '…' : first;
  }

  private recordRecent(tex: string): void {
    const next = [tex, ...this.recent().filter((x) => x !== tex)].slice(0, 16);
    this.recent.set(next);
    saveRecent(next);
  }

  pickSymbol(sym: MathSymbolEntry): void {
    this.recordRecent(sym.tex);
    if (this.builderMode()) {
      const cur = this.draftTex();
      this.draftTex.set(cur ? `${cur} ${sym.tex}` : sym.tex);
      return;
    }
    this.symbolSelected.emit({
      tex: sym.tex,
      displayBlock: sym.tex.includes('\n') || this.displayBlock(),
      cursorOffset: sym.cursorOffset,
    });
    this.closed.emit();
  }

  insertBuilderFormula(): void {
    const tex = this.draftTex().trim();
    if (!tex) return;
    this.symbolSelected.emit({
      tex,
      displayBlock: this.displayBlock() || tex.includes('\n'),
    });
    this.closed.emit();
  }
}

import { Component, input, output } from '@angular/core';
import { FormsModule } from '@angular/forms';

export interface ChatLibCollectionOption {
  id: string;
  name: string;
  path: string;
  totalCount: number;
}

export interface ChatLibSourceOption {
  id: string;
  slug: string;
  title: string;
}

@Component({
  selector: 'lk-chat-options-popover',
  standalone: true,
  imports: [FormsModule],
  template: `
    <div class="options-popover" role="dialog" aria-label="Chat options" (click)="$event.stopPropagation()">
      <div class="opt-head">
        <span class="opt-title">Chat options</span>
        <button type="button" class="ghost sm" (click)="close.emit()" aria-label="Close">×</button>
      </div>

      @if (mode() === 'reader' || mode() === 'manuscript') {
        <div class="opt-section">
          <label class="opt-toggle">
            <input
              type="checkbox"
              [checked]="searchLibrary()"
              [disabled]="isRunning()"
              (change)="toggleSearchLibrary.emit($any($event.target).checked)"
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
                  (click)="setLibraryAll.emit()"
                >
                  All sources
                </button>
                <button
                  type="button"
                  class="pill tiny-pill"
                  [class.active]="libraryRestricted()"
                  [disabled]="isRunning()"
                  (click)="enableLibraryRestrict.emit()"
                >
                  Restrict to…
                </button>
              </div>

              @if (libraryRestricted()) {
                @if (libScopeLoading()) {
                  <div class="lib-empty muted">Loading collections and sources…</div>
                } @else {
                  @if (collectionOptions().length > 0) {
                    <div class="lib-group">
                      <div class="lib-group-lbl muted">Collections</div>
                      <div class="lib-pills">
                        @for (c of collectionOptions(); track c.id) {
                          <button
                            type="button"
                            class="pill tiny-pill"
                            [class.active]="libraryCollections().includes(c.id)"
                            [disabled]="isRunning()"
                            (click)="toggleCollection.emit(c.id)"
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
                      (ngModelChange)="libSourceQueryChange.emit($event)"
                      name="libSrcFilter"
                      placeholder="Filter sources by title or slug…"
                    />
                    <div class="lib-src-list">
                      @if (filteredSources().length === 0) {
                        <div class="lib-empty muted">No matching sources.</div>
                      } @else {
                        @for (s of filteredSources(); track s.id) {
                          <button
                            type="button"
                            class="lib-src-opt"
                            [class.selected]="librarySources().includes(s.id)"
                            [disabled]="isRunning()"
                            (click)="toggleSource.emit(s.id)"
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
              <span class="opt-toggle-hint muted">
                Pre-summarize full document text with {{ secondaryBriefModelLabel() }} (configurable in Model &amp; thinking; slower per turn)
              </span>
            </span>
          </label>

          <label class="opt-toggle">
            <input
              type="checkbox"
              [checked]="propose()"
              [disabled]="isRunning()"
              (change)="togglePropose.emit($any($event.target).checked)"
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
              (change)="togglePropose.emit($any($event.target).checked)"
            />
            <span class="opt-toggle-body">
              <span class="opt-toggle-title">Allow proposals</span>
              <span class="opt-toggle-hint muted">Record synthesis, model, RQ, highlight annotation &amp; AI research note proposals</span>
            </span>
          </label>
        </div>
      }
    </div>
  `,
  styles: [`
    .options-popover {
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
    .opt-head { display: flex; align-items: center; justify-content: space-between; gap: 0.35rem; }
    .opt-title { font-size: 0.8rem; font-weight: 640; color: var(--text); }
    .opt-section { display: flex; flex-direction: column; gap: 0.4rem; }
    .opt-divider { padding-top: 0.45rem; border-top: 1px solid var(--border); }
    .opt-toggle { display: flex; align-items: flex-start; gap: 0.45rem; cursor: pointer; font-size: 0.8rem; }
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
    .link-check { font-weight: 700; color: var(--accent); text-align: center; }
    .lib-src-main { display: flex; flex-direction: column; min-width: 0; }
    .link-lbl { font-weight: 540; color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .link-sub { font-size: 0.72rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .lib-empty { font-size: 0.76rem; padding: 0.35rem; text-align: center; }
  `],
})
export class ChatOptionsPopoverComponent {
  readonly mode = input<'reader' | 'synth' | 'manuscript'>('synth');
  readonly isRunning = input<boolean>(false);
  readonly searchLibrary = input<boolean>(false);
  readonly libraryRestricted = input<boolean>(false);
  readonly libScopeLoading = input<boolean>(false);
  readonly collectionOptions = input<ChatLibCollectionOption[]>([]);
  readonly libraryCollections = input<string[]>([]);
  readonly libSourceQuery = input<string>('');
  readonly filteredSources = input<ChatLibSourceOption[]>([]);
  readonly librarySources = input<string[]>([]);
  readonly fullSource = input<boolean>(false);
  readonly secondaryBriefModelLabel = input<string>('Secondary LLM');
  readonly propose = input<boolean>(false);

  readonly close = output<void>();
  readonly toggleSearchLibrary = output<boolean>();
  readonly setLibraryAll = output<void>();
  readonly enableLibraryRestrict = output<void>();
  readonly toggleCollection = output<string>();
  readonly libSourceQueryChange = output<string>();
  readonly toggleSource = output<string>();
  readonly fullSourceChange = output<boolean>();
  readonly togglePropose = output<boolean>();
}

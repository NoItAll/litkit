import { Component, input, output } from '@angular/core';
import type { ContextPageChip } from '../core/chat-panel-helpers';

@Component({
  selector: 'lk-chat-context-bar',
  standalone: true,
  template: `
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
            [disabled]="disabled()"
            (click)="toggleIncludeCurrentPage.emit()"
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
            [disabled]="disabled()"
            (click)="toggleIncludeCurrentPage.emit()"
            [title]="includeCurrentPage()
              ? 'Full document text is loaded into chat context — click to turn off'
              : 'Click to include document text in chat context'"
          >
            {{ includeCurrentPage() ? '✓ ' : '+ ' }}Document text
          </button>
        }

        @for (chip of contextPageChips(); track chip.key) {
          <span class="chip linked-chip page-chip">
            <span class="page-chip-lbl">{{ chip.label }}</span>
            <button
              type="button"
              class="linked-chip-x"
              [disabled]="disabled()"
              (click)="removeContextPages.emit(chip.pages)"
              [attr.aria-label]="'Remove ' + chip.label"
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
            [disabled]="disabled()"
            (click)="togglePageContextMenu.emit($event)"
            title="Load whole pages (e.g. 1, 3-5) or choose annotations for chat context"
          >
            + Pages
          </button>
        }

        @if (annotationsCount() > 0 || mode() === 'manuscript') {
          @if (includeAnnotations()) {
            <span class="chip linked-chip ann-ctx-chip">
              <button
                type="button"
                class="linked-chip-open"
                [attr.aria-expanded]="pageContextMenuOpen()"
                [disabled]="disabled()"
                (click)="togglePageContextMenu.emit($event)"
                [title]="mode() === 'manuscript' && annotationsCount() === 0
                  ? 'Dossier annotations & margin notes are loaded in chat — click × to exclude'
                  : 'Your annotations & notes are loaded in chat — click to choose specific annotations or × to exclude'"
              >
                Annotations@if (annotationsCount() > 0) { ({{ activeAnnotationsCountLabel() }})}
              </button>
              <button
                type="button"
                class="linked-chip-x"
                [disabled]="disabled()"
                (click)="toggleIncludeAnnotations.emit(false)"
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
              [disabled]="disabled()"
              (click)="toggleIncludeAnnotations.emit(true)"
              title="Include your annotations & margin notes in chat context"
            >
              + Annotations@if (annotationsCount() > 0) { ({{ annotationsCount() }})}
            </button>
          }
        }
      }

      @for (ref of visibleLinkedRefs(); track ref) {
        <span class="chip linked-chip">
          <button
            type="button"
            class="linked-chip-open"
            (click)="openLinkedRef.emit(ref)"
            [title]="'Inspect ' + ref"
          >
            {{ linkedLabel()(ref) }}
          </button>
          <button
            type="button"
            class="linked-chip-x"
            (click)="removeLinkedRef.emit(ref)"
            aria-label="Unlink item"
          >
            ×
          </button>
        </span>
      }
    </div>
  `,
  styles: [`
    :host { display: block; flex: 0 0 auto; }
    .context-bar {
      display: flex;
      flex-wrap: wrap;
      gap: 0.35rem;
      padding: 0.5rem 0.85rem;
      border-bottom: 1px solid var(--border);
      background: var(--surface-2);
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
    .page-chip { max-width: 150px; }
    .page-chip-lbl { font-size: 0.75rem; font-weight: 550; white-space: nowrap; }
    .ann-ctx-chip { background: var(--surface); color: var(--text); border-color: var(--border-strong); }
  `],
})
export class ChatContextBarComponent {
  readonly mode = input<'reader' | 'synth' | 'manuscript' | 'grading'>('synth');
  readonly isDocChat = input(false);
  readonly disabled = input(false);
  readonly contextChips = input<string[]>([]);
  readonly totalPages = input(0);
  readonly currentPage = input<number | null>(null);
  readonly currentPageLabel = input('');
  readonly includeCurrentPage = input(false);
  readonly contextPageChips = input<ContextPageChip[]>([]);
  readonly pageContextMenuOpen = input(false);
  readonly annotationsCount = input(0);
  readonly includeAnnotations = input(true);
  readonly activeAnnotationsCountLabel = input('');
  readonly visibleLinkedRefs = input<string[]>([]);
  readonly linkedLabel = input<(ref: string) => string>((ref) => ref);

  readonly toggleIncludeCurrentPage = output<void>();
  readonly removeContextPages = output<readonly number[]>();
  readonly togglePageContextMenu = output<Event>();
  readonly toggleIncludeAnnotations = output<boolean>();
  readonly openLinkedRef = output<string>();
  readonly removeLinkedRef = output<string>();
}

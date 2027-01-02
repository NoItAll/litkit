import { Component, input, output } from '@angular/core';
import { HL_COLORS, type HlColor } from '../core/annotations.service';
import type { AutoSelectMode, ViewerMode } from '../core/source-viewer-helpers';
import { capitalize } from '../core/ui-utils';

@Component({
  selector: 'lk-source-selection-bar',
  standalone: true,
  template: `
    <div
      class="selection-bar row between"
      [class.has-selection]="selectionReady()"
      role="toolbar"
      aria-label="Reading and text selection actions"
    >
      <div class="row hl-tools">
        <div class="row hl-dots" [class.hl-dots-muted]="effectiveAutoMode() === 'code'" role="group" aria-label="Arm annotation color">
          @for (c of hlColors; track c) {
            <button
              type="button"
              [class]="'hl-dot dot-' + c + (armedColor() === c ? ' armed' : '')"
              [title]="selectionReady() ? 'Annotate selection ' + c : (armedColor() === c ? 'Disarm ' + c + ' annotation tool (Esc)' : 'Arm ' + c + ' annotation tool (turns off Auto-code)')"
              [attr.aria-pressed]="!selectionReady() && armedColor() === c"
              (click)="colorClick.emit(c)"
            >
              <span class="sr-only">{{ selectionReady() ? 'Annotate ' + c : c }}</span>
            </button>
          }
        </div>
        @if (!selectionReady()) {
          <span class="tools-sep" aria-hidden="true"></span>
          <div class="seg auto-mode-seg" role="radiogroup" aria-label="Mutually exclusive auto mode">
            <button
              type="button"
              role="radio"
              [class.active]="effectiveAutoMode() === 'off'"
              [attr.aria-checked]="effectiveAutoMode() === 'off'"
              (click)="autoModeChange.emit('off')"
              title="Manual selection actions"
            >
              Off
            </button>
            <button
              type="button"
              role="radio"
              [class.active]="effectiveAutoMode() === 'note'"
              [attr.aria-checked]="effectiveAutoMode() === 'note'"
              (click)="autoModeChange.emit('note')"
              title="Open note popover after annotating (disjoint from Auto-code)"
            >
              Auto-note
            </button>
            @if (mode() === 'paper') {
              <button
                type="button"
                role="radio"
                [class.active]="effectiveAutoMode() === 'code'"
                [attr.aria-checked]="effectiveAutoMode() === 'code'"
                (click)="autoModeChange.emit('code')"
                title="Drag text to code directly without annotating (disjoint from Auto-note and annotation colors)"
              >
                Auto-code
              </button>
            }
          </div>
        }
      </div>

      @if (selectionReady()) {
        <div class="row sel-active-slot">
          <span class="sel-preview muted">“{{ selectionPreview() }}”</span>
          <div class="row sel-actions">
            <button
              type="button"
              class="sm primary"
              (click)="discuss.emit()"
              title="Send this passage to Chat to discuss it"
            >
              Discuss…
            </button>
            @if (mode() === 'paper') {
              <button type="button" class="sm" (click)="code.emit()" title="Assign a codebook label to this passage">+ Code</button>
              <button type="button" class="sm" (click)="createClaim.emit()" title="Create a grounded claim backed by this verbatim passage">+ Claim</button>
            } @else {
              <button
                type="button"
                class="sm"
                (click)="addComment.emit()"
                title="Add a review note for this passage (opens Review notes tab)"
              >
                + Review note
              </button>
              <button
                type="button"
                class="ghost sm"
                (click)="checkCitation.emit()"
                title="Match this passage against scanned citations or check it in Grading Chat"
              >
                Check citation
              </button>
            }
            <button type="button" class="ghost sm" (click)="copy.emit()">Copy</button>
            <button type="button" class="ghost sm" (click)="clearSelection.emit()" aria-label="Clear selection">✕</button>
          </div>
        </div>
      } @else {
        <span class="sel-idle-hint muted">
          @if (crossPageHint()) {
            Selections stay on one page
          } @else if (effectiveAutoMode() === 'code') {
            Auto-code active — drag text to code directly (no annotation) · Esc to turn off
          } @else if (armedColor(); as ac) {
            {{ capitalize(ac) }} annotation tool armed{{ effectiveAutoMode() === 'note' ? ' (Auto-note)' : '' }} — drag text to annotate · Esc to disarm
          } @else {
            {{ mode() === 'grading' ? 'Select text to annotate, discuss, add a review note, or check a citation' : 'Select text to annotate, code, discuss, or create a claim' }}
          }
        </span>
      }
    </div>
  `,
  styles: [`
    :host { display: block; flex: 0 0 auto; }
    .hl-dots { gap: 0.28rem; transition: opacity 120ms ease; }
    .hl-dots-muted { opacity: 0.45; }
    .hl-dots-muted:hover { opacity: 0.9; }
    .tools-sep { width: 1px; height: 16px; background: var(--border-strong); margin: 0 0.15rem; }
    .auto-mode-seg button { font-size: 0.73rem; min-height: 24px; padding: 0.08rem 0.48rem; }
    .hl-dot {
      position: relative;
      width: 18px;
      height: 18px;
      min-height: 18px;
      padding: 0;
      border-radius: 50%;
      border: 1.5px solid var(--border-strong);
      cursor: pointer;
    }
    .hl-dot.armed { box-shadow: 0 0 0 2px var(--surface), 0 0 0 4px var(--accent); border-color: var(--accent); }
    .dot-yellow { background: #ffd600; }
    .dot-green { background: #34c269; }
    .dot-red { background: #e85555; }
    .dot-blue { background: #4a8df0; }

    .selection-bar {
      flex: 0 0 40px;
      height: 40px;
      min-height: 40px;
      max-height: 40px;
      padding: 0 0.8rem;
      background: var(--surface-2);
      border-bottom: 1px solid var(--border);
      gap: 0.65rem;
      overflow: hidden;
      flex-wrap: nowrap;
      transition: background-color 120ms ease, border-color 120ms ease;
    }
    .selection-bar.has-selection { background: var(--surface); border-bottom-color: var(--accent); }
    .hl-tools { flex: 0 0 auto; gap: 0.3rem; flex-wrap: nowrap; }
    .sel-idle-hint {
      font-size: 0.79rem;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      text-align: right;
      min-width: 0;
    }
    .sel-active-slot { flex: 1 1 auto; min-width: 0; justify-content: flex-end; gap: 0.5rem; flex-wrap: nowrap; }
    .sel-preview {
      font-family: var(--font-read);
      font-size: 0.8rem;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      min-width: 0;
      max-width: 190px;
    }
    .sel-actions { gap: 0.25rem; flex: 0 0 auto; flex-wrap: nowrap; }
  `],
})
export class SourceSelectionBarComponent {
  readonly hlColors = HL_COLORS;
  readonly capitalize = capitalize;

  readonly mode = input<ViewerMode>('paper');
  readonly selectionReady = input(false);
  readonly selectionPreview = input('');
  readonly armedColor = input<HlColor | null>(null);
  readonly effectiveAutoMode = input<AutoSelectMode>('note');
  readonly crossPageHint = input(false);

  readonly colorClick = output<HlColor>();
  readonly autoModeChange = output<AutoSelectMode>();
  readonly discuss = output<void>();
  readonly code = output<void>();
  readonly createClaim = output<void>();
  readonly addComment = output<void>();
  readonly checkCitation = output<void>();
  readonly copy = output<void>();
  readonly clearSelection = output<void>();
}

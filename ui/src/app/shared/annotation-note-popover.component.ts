import { Component, ElementRef, afterRenderEffect, input, output, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { HL_COLORS, type HlColor } from '../core/annotations.service';
import { OwnerBadgeComponent } from './owner-badge.component';

@Component({
  selector: 'lk-annotation-note-popover',
  standalone: true,
  imports: [FormsModule, OwnerBadgeComponent],
  template: `
    @let ann = annotation();
    <section
      [class]="'ann-note-popover ann-border-' + String(ann['color'] || 'yellow')"
      role="dialog"
      aria-label="Annotation note"
      (click)="$event.stopPropagation()"
    >
      <div class="row between ann-pop-head">
        <div class="row">
          <strong>Annotation Note</strong>
          @if (ann['owner'] === 'agent') {
            <lk-owner-badge
              owner="agent"
              [originActor]="ann['origin_actor'] ? String(ann['origin_actor']) : 'agent'"
              [originModel]="ann['origin_model'] ? String(ann['origin_model']) : null"
            />
          }
          @if (pageRef()) {
            <span class="mono muted">{{ pageRef() }}</span>
          }
        </div>
        <div class="row">
          <div class="row hl-dots">
            @for (c of hlColors; track c) {
              <button
                type="button"
                [class]="'hl-dot sm-dot dot-' + c + (String(ann['color'] || 'yellow') === c ? ' armed' : '')"
                [title]="'Color ' + c"
                (click)="recolor.emit(c)"
              >
                <span class="sr-only">{{ c }}</span>
              </button>
            }
          </div>
          <button type="button" class="ghost sm" (click)="close.emit(true)" aria-label="Close annotation note">✕</button>
        </div>
      </div>

      <textarea
        #annNoteTextarea
        [ngModel]="note()"
        (ngModelChange)="noteChange.emit($event)"
        name="annPopNote"
        rows="4"
        class="ann-pop-textarea"
        placeholder="Write a note for this annotation… (Cmd/Ctrl+Enter to save, Esc to close)"
        (keydown)="onKeydown($event)"
      ></textarea>

      <div class="lk-quote-box ann-pop-quote">
        <p class="ann-pop-quote-text prose">“{{ ann['text'] }}”</p>
      </div>

      <div class="row between ann-pop-foot">
        <div class="row">
          <button
            type="button"
            class="ghost sm"
            (click)="primaryAction.emit()"
            [title]="mode() === 'grading' ? 'Create a review note from this annotation (opens Review notes tab)' : 'Create a grounded claim from this annotation'"
          >
            {{ mode() === 'grading' ? '+ Review note' : '+ Claim' }}
          </button>
          @if (ann['owner'] === 'agent') {
            <button
              type="button"
              class="ghost sm"
              [disabled]="saving()"
              (click)="approve.emit()"
              title="Promote this AI annotation to human-owned so agents cannot overwrite it"
            >
              Approve ✓
            </button>
          }
          @if (confirmDelete()) {
            <button type="button" class="danger sm" (click)="confirmDeleteAction.emit()">Delete with note?</button>
            <button type="button" class="ghost sm" (click)="cancelDelete.emit()">Cancel</button>
          } @else {
            <button type="button" class="ghost sm danger-text" (click)="requestDelete.emit()">Delete</button>
          }
        </div>
        <div class="row">
          <button type="button" class="ghost sm" (click)="close.emit(false)">Cancel</button>
          <button type="button" class="primary sm" [disabled]="saving()" (click)="save.emit()">
            {{ saving() ? 'Saving…' : 'Save' }}
          </button>
        </div>
      </div>
    </section>
  `,
  styles: [`
    .ann-note-popover {
      position: absolute;
      top: 5.4rem;
      right: 1rem;
      width: min(380px, calc(100% - 2rem));
      background: var(--surface);
      border: 1px solid var(--border);
      border-left-width: 4px;
      border-radius: var(--radius);
      box-shadow: var(--shadow-md);
      padding: 0.75rem 0.85rem;
      z-index: 35;
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
    }
    .ann-border-yellow { border-left-color: #e6be00; }
    .ann-border-green { border-left-color: #2eb860; }
    .ann-border-red { border-left-color: #dd4a4a; }
    .ann-border-blue { border-left-color: #3d7fe0; }
    .ann-pop-head { font-size: 0.84rem; }
    .hl-dots { gap: 0.28rem; }
    .hl-dot.sm-dot { width: 14px; height: 14px; min-height: 14px; }
    .hl-dot.armed { box-shadow: 0 0 0 2px var(--surface), 0 0 0 4px var(--accent); border-color: var(--accent); }
    .dot-yellow { background: #ffd600; }
    .dot-green { background: #34c269; }
    .dot-red { background: #e85555; }
    .dot-blue { background: #4a8df0; }
    .ann-pop-quote { margin: 0; }
    .ann-pop-quote-text {
      margin: 0;
      font-size: 0.82rem;
      line-height: 1.42;
      color: var(--text);
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
    }
    .ann-pop-textarea { width: 100%; min-height: 82px; font-size: 0.85rem; line-height: 1.5; resize: vertical; }
    .ann-pop-foot { padding-top: 0.25rem; border-top: 1px solid var(--border); }
  `],
})
export class AnnotationNotePopoverComponent {
  readonly String = String;
  readonly hlColors = HL_COLORS;

  readonly annotation = input.required<Record<string, unknown>>();
  readonly pageRef = input<string>('');
  readonly mode = input<'paper' | 'grading'>('paper');
  readonly note = input<string>('');
  readonly saving = input<boolean>(false);
  readonly confirmDelete = input<boolean>(false);
  readonly focusTick = input<number>(0);

  readonly noteChange = output<string>();
  readonly recolor = output<HlColor>();
  readonly close = output<boolean>();
  readonly primaryAction = output<void>();
  readonly approve = output<void>();
  readonly requestDelete = output<void>();
  readonly confirmDeleteAction = output<void>();
  readonly cancelDelete = output<void>();
  readonly save = output<void>();

  private readonly taRef = viewChild<ElementRef<HTMLTextAreaElement>>('annNoteTextarea');
  private lastFocusTick = 0;

  constructor() {
    afterRenderEffect(() => {
      const tick = this.focusTick();
      const ta = this.taRef()?.nativeElement;
      if (tick > 0 && tick !== this.lastFocusTick && ta) {
        this.lastFocusTick = tick;
        ta.focus();
        const end = ta.value.length;
        ta.setSelectionRange?.(end, end);
      }
    });
  }

  onKeydown(ev: KeyboardEvent): void {
    if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
      ev.preventDefault();
      this.save.emit();
    }
  }
}

import { Component, DestroyRef, ElementRef, OnDestroy, computed, inject, input, output, signal } from '@angular/core';
import { READER_SPLIT_MAX_PCT, READER_SPLIT_MIN_PCT, clampSplitPct, writeSplitPct } from '../core/ui-utils';

/** Draggable & keyboard-accessible vertical split-pane separator shared by Papers and Grading. */
@Component({
  selector: 'lk-split-handle',
  standalone: true,
  template: '',
  host: {
    class: 'split-handle',
    role: 'separator',
    'aria-orientation': 'vertical',
    tabindex: '0',
    title: 'Drag to resize · Double-click to reset',
    '[class.active]': 'dragging()',
    '[attr.aria-label]': 'ariaLabel()',
    '[attr.aria-valuenow]': 'roundedPct()',
    '[attr.aria-valuemin]': 'minPct',
    '[attr.aria-valuemax]': 'maxPct',
    '(pointerdown)': 'onPointerDown($event)',
    '(dblclick)': 'reset()',
    '(keydown)': 'onKeydown($event)',
  },
  styles: [`
    :host { position: relative; flex: 0 0 7px; width: 7px; cursor: col-resize; background: transparent; touch-action: none; user-select: none; display: flex; align-items: center; justify-content: center; z-index: 5; }
    :host::before { content: ''; width: 1px; height: 100%; background: var(--border); transition: width 100ms ease, background-color 100ms ease; }
    :host(:hover)::before, :host(:focus-visible)::before, :host(.active)::before { width: 3px; background: var(--accent); }
  `],
})
export class SplitHandleComponent implements OnDestroy {
  private readonly elRef = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly destroyRef = inject(DestroyRef);

  readonly pct = input.required<number>();
  readonly storageKey = input.required<string>();
  readonly defaultPct = input<number>(60);
  readonly ariaLabel = input<string>('Resize panels');
  readonly pctChange = output<number>();
  readonly draggingChange = output<boolean>();

  readonly minPct = READER_SPLIT_MIN_PCT;
  readonly maxPct = READER_SPLIT_MAX_PCT;
  readonly dragging = signal(false);
  readonly roundedPct = computed(() => Math.round(this.pct()));
  private cleanup: (() => void) | null = null;

  constructor() { this.destroyRef.onDestroy(() => this.stopDrag()); }
  ngOnDestroy(): void { this.stopDrag(); }

  onPointerDown(ev: PointerEvent): void {
    if (ev.button !== 0) return;
    const body = this.elRef.nativeElement.parentElement;
    if (!body) return;
    this.stopDrag();
    this.dragging.set(true);
    this.draggingChange.emit(true);
    const pointerId = ev.pointerId;
    const def = this.defaultPct();
    const prevUserSelect = typeof document !== 'undefined' ? document.body.style.userSelect : '';
    if (typeof document !== 'undefined') document.body.style.userSelect = 'none';
    let moved = false;
    let lastPct = this.pct();
    const onMove = (me: PointerEvent) => {
      if (me.pointerId !== pointerId) return;
      const rect = body.getBoundingClientRect();
      if (rect.width <= 0) return;
      moved = true;
      me.preventDefault();
      lastPct = clampSplitPct(((me.clientX - rect.left) / rect.width) * 100, def);
      this.pctChange.emit(lastPct);
    };
    const finish = () => {
      this.stopDrag();
      if (moved) writeSplitPct(this.storageKey(), lastPct);
    };
    const onUp = (ue: PointerEvent) => { if (ue.pointerId === pointerId) finish(); };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('blur', finish);
    this.cleanup = () => {
      if (typeof document !== 'undefined') document.body.style.userSelect = prevUserSelect;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('blur', finish);
    };
  }

  onKeydown(ev: KeyboardEvent): void {
    const def = this.defaultPct();
    const step = ev.shiftKey ? 5 : 2;
    let next: number | null = null;
    if (ev.key === 'ArrowLeft') next = this.pct() - step;
    else if (ev.key === 'ArrowRight') next = this.pct() + step;
    else if (ev.key === 'Home') next = READER_SPLIT_MIN_PCT;
    else if (ev.key === 'End') next = READER_SPLIT_MAX_PCT;
    else if (ev.key === 'Enter' || ev.key === '0') next = def;
    if (next === null) return;
    ev.preventDefault();
    const clamped = clampSplitPct(next, def);
    this.pctChange.emit(clamped);
    writeSplitPct(this.storageKey(), clamped);
  }

  reset(): void {
    const def = this.defaultPct();
    this.pctChange.emit(def);
    writeSplitPct(this.storageKey(), def);
  }

  private stopDrag(): void {
    if (this.dragging()) {
      this.dragging.set(false);
      this.draggingChange.emit(false);
    }
    if (this.cleanup) {
      this.cleanup();
      this.cleanup = null;
    }
  }
}

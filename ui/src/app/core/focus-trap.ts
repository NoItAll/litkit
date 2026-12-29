/**
 * Reusable modal focus trap utility & Angular directive (U4-28 / U8-22).
 * - Moves keyboard focus inside the dialog when opened.
 * - Traps Tab / Shift+Tab within the topmost active dialog.
 * - Restores focus to the previously focused element on close.
 */
import { DestroyRef, Directive, ElementRef, effect, inject, input, output } from '@angular/core';

export const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
  'details > summary',
].join(', ');

const activeTrapStack: HTMLElement[] = [];

function getDoc(el: HTMLElement): Document | undefined {
  return el.ownerDocument ?? (typeof document !== 'undefined' ? document : undefined);
}

function isOutside(container: HTMLElement, el: HTMLElement | null): boolean {
  return !el || !(typeof container.contains === 'function' && container.contains(el));
}

function isElementVisible(el: HTMLElement): boolean {
  if (typeof el.hasAttribute === 'function' && el.hasAttribute('hidden')) return false;
  if (typeof el.getAttribute === 'function' && el.getAttribute('aria-hidden') === 'true') return false;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    try {
      const cs = window.getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    } catch {
      // Ignore non-DOM mock elements in unit tests
    }
  }
  if (typeof el.getClientRects === 'function') {
    return el.getClientRects().length > 0;
  }
  return true;
}

export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  if (!container || typeof container.querySelectorAll !== 'function') return [];
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(isElementVisible);
}

export function focusInitialElement(container: HTMLElement): HTMLElement | null {
  const focusables = getFocusableElements(container);
  const preferred = focusables.find(
    (el) =>
      typeof el.hasAttribute === 'function' &&
      (el.hasAttribute('data-autofocus') || el.hasAttribute('autofocus')),
  );
  const target = preferred ?? focusables[0] ?? container;
  if (target === container && typeof container.hasAttribute === 'function' && !container.hasAttribute('tabindex')) {
    container.setAttribute('tabindex', '-1');
  }
  if (typeof target.focus === 'function') {
    target.focus();
  }
  return target;
}

export function trapTabKey(
  ev: KeyboardEvent,
  container: HTMLElement,
  doc: Document | undefined = getDoc(container),
): boolean {
  if (ev.key !== 'Tab') return false;
  const focusables = getFocusableElements(container);
  if (focusables.length === 0) {
    ev.preventDefault();
    if (typeof container.hasAttribute === 'function' && !container.hasAttribute('tabindex')) {
      container.setAttribute('tabindex', '-1');
    }
    if (typeof container.focus === 'function') container.focus();
    return true;
  }
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const active = (doc?.activeElement ?? null) as HTMLElement | null;
  const outside = isOutside(container, active);

  if (ev.shiftKey) {
    if (outside || active === first) {
      ev.preventDefault();
      last.focus();
      return true;
    }
  } else if (outside || active === last) {
    ev.preventDefault();
    first.focus();
    return true;
  }
  return false;
}

export interface FocusTrapOptions {
  doc?: Document;
  initialFocus?: boolean;
  restoreFocus?: boolean;
  restoreFocusTo?: HTMLElement | null;
  onEscape?: (ev: KeyboardEvent) => void;
}

export function createFocusTrap(container: HTMLElement, options: FocusTrapOptions = {}): () => void {
  const doc = options.doc ?? getDoc(container);
  const rawPrev =
    options.restoreFocusTo !== undefined
      ? options.restoreFocusTo
      : ((doc?.activeElement ?? null) as HTMLElement | null);
  const prevFocus = rawPrev && isOutside(container, rawPrev) ? rawPrev : null;

  if (typeof container.hasAttribute === 'function' && !container.hasAttribute('tabindex')) {
    container.setAttribute('tabindex', '-1');
  }

  activeTrapStack.push(container);

  if (options.initialFocus !== false) {
    focusInitialElement(container);
  }

  const onKeydown = (ev: Event): void => {
    const kev = ev as KeyboardEvent;
    if (activeTrapStack[activeTrapStack.length - 1] !== container) return;
    if (kev.key === 'Tab') {
      trapTabKey(kev, container, doc);
    } else if (kev.key === 'Escape' && options.onEscape) {
      options.onEscape(kev);
    }
  };

  doc?.addEventListener('keydown', onKeydown, true);

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    doc?.removeEventListener('keydown', onKeydown, true);
    const idx = activeTrapStack.lastIndexOf(container);
    if (idx >= 0) activeTrapStack.splice(idx, 1);

    if (
      options.restoreFocus !== false &&
      prevFocus &&
      prevFocus !== container &&
      isOutside(container, prevFocus) &&
      prevFocus.isConnected !== false &&
      typeof prevFocus.focus === 'function'
    ) {
      prevFocus.focus();
    }
  };
}

@Directive({
  selector: '[lkFocusTrap]',
  standalone: true,
})
export class FocusTrapDirective {
  private readonly el = inject(ElementRef<HTMLElement>);
  private readonly destroyRef = inject(DestroyRef);

  readonly lkFocusTrap = input<boolean | ''>(true);
  readonly trapEscape = input<boolean>(false);
  readonly escapeClose = output<void>();

  private cleanup: (() => void) | null = null;

  constructor() {
    effect((onCleanup) => {
      const enabled = this.lkFocusTrap() !== false;
      if (!enabled) {
        this.teardown();
        return;
      }
      const host = this.el.nativeElement;
      const active = (getDoc(host)?.activeElement as HTMLElement | null) ?? null;
      const capturedPrev = active && isOutside(host, active) ? active : null;
      let cancelled = false;
      queueMicrotask(() => {
        if (cancelled) return;
        this.teardown();
        this.cleanup = createFocusTrap(host, {
          restoreFocusTo: capturedPrev,
          onEscape: (ev) => {
            if (!this.trapEscape()) return;
            ev.stopPropagation();
            this.escapeClose.emit();
          },
        });
      });
      onCleanup(() => {
        cancelled = true;
        this.teardown();
      });
    });

    this.destroyRef.onDestroy(() => this.teardown());
  }

  private teardown(): void {
    if (this.cleanup) {
      const fn = this.cleanup;
      this.cleanup = null;
      fn();
    }
  }
}

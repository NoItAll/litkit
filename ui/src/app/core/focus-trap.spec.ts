import { describe, expect, it, vi } from 'vitest';
import { createFocusTrap, focusInitialElement, getFocusableElements, trapTabKey } from './focus-trap';

class FakeElement {
  attrs = new Map<string, string>();
  isConnected = true;
  ownerDocument: FakeDocument;
  children: FakeElement[] = [];

  constructor(
    readonly name: string,
    doc: FakeDocument,
    attrs: Record<string, string> = {},
  ) {
    this.ownerDocument = doc;
    for (const [k, v] of Object.entries(attrs)) this.attrs.set(k, v);
  }

  hasAttribute(k: string): boolean {
    return this.attrs.has(k);
  }

  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null;
  }

  setAttribute(k: string, v: string): void {
    this.attrs.set(k, v);
  }

  focus(): void {
    this.ownerDocument.activeElement = this;
  }

  contains(el: unknown): boolean {
    if (el === this) return true;
    return this.children.some((c) => c.contains(el));
  }

  querySelectorAll(): FakeElement[] {
    return this.children;
  }
}

class FakeDocument {
  activeElement: FakeElement | null = null;
  private listeners = new Map<string, Set<(ev: Event) => void>>();

  addEventListener(type: string, fn: (ev: Event) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: (ev: Event) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  dispatchKey(key: string, shiftKey = false): { defaultPrevented: boolean } {
    let defaultPrevented = false;
    const ev = {
      key,
      shiftKey,
      preventDefault: () => {
        defaultPrevented = true;
      },
    } as unknown as KeyboardEvent;
    for (const fn of Array.from(this.listeners.get('keydown') ?? [])) {
      fn(ev);
    }
    return { defaultPrevented };
  }
}

describe('focus-trap utility (U4-28 / U8-22)', () => {
  it('filters hidden elements and prefers data-autofocus on initial focus', () => {
    const doc = new FakeDocument();
    const modal = new FakeElement('modal', doc);
    const hiddenBtn = new FakeElement('hidden', doc, { hidden: '' });
    const firstBtn = new FakeElement('first', doc);
    const autoBtn = new FakeElement('auto', doc, { 'data-autofocus': '' });
    modal.children = [hiddenBtn, firstBtn, autoBtn];

    const focusables = getFocusableElements(modal as unknown as HTMLElement);
    expect(focusables.map((x) => (x as unknown as FakeElement).name)).toEqual(['first', 'auto']);

    focusInitialElement(modal as unknown as HTMLElement);
    expect(doc.activeElement).toBe(autoBtn);
  });

  it('auto-focuses modal, traps Tab/Shift+Tab inside, calls Escape, and restores focus on close', () => {
    const doc = new FakeDocument();
    const opener = new FakeElement('opener', doc);
    doc.activeElement = opener;

    const modal = new FakeElement('modal', doc);
    const btn1 = new FakeElement('btn1', doc);
    const btn2 = new FakeElement('btn2', doc);
    modal.children = [btn1, btn2];

    const onEscape = vi.fn();
    const deactivate = createFocusTrap(modal as unknown as HTMLElement, {
      doc: doc as unknown as Document,
      onEscape,
    });

    // Focus moved inside modal on open
    expect(doc.activeElement).toBe(btn1);
    expect(modal.getAttribute('tabindex')).toBe('-1');

    // Shift+Tab on first focusable wraps to last
    const shiftWrap = doc.dispatchKey('Tab', true);
    expect(shiftWrap.defaultPrevented).toBe(true);
    expect(doc.activeElement).toBe(btn2);

    // Tab on last focusable wraps to first
    const fwdWrap = doc.dispatchKey('Tab', false);
    expect(fwdWrap.defaultPrevented).toBe(true);
    expect(doc.activeElement).toBe(btn1);

    // Tab while focus is outside modal pulls it back inside
    doc.activeElement = opener;
    const pullIn = doc.dispatchKey('Tab', false);
    expect(pullIn.defaultPrevented).toBe(true);
    expect(doc.activeElement).toBe(btn1);

    // Escape invokes callback
    doc.dispatchKey('Escape');
    expect(onEscape).toHaveBeenCalledTimes(1);

    // Closing restores focus to opener
    deactivate();
    expect(doc.activeElement).toBe(opener);
  });

  it('traps focus on container itself when modal has no focusable children', () => {
    const doc = new FakeDocument();
    const modal = new FakeElement('empty-modal', doc);
    let prevented = false;
    const handled = trapTabKey(
      { key: 'Tab', shiftKey: false, preventDefault: () => { prevented = true; } } as unknown as KeyboardEvent,
      modal as unknown as HTMLElement,
      doc as unknown as Document,
    );
    expect(handled).toBe(true);
    expect(prevented).toBe(true);
    expect(doc.activeElement).toBe(modal);
    expect(modal.getAttribute('tabindex')).toBe('-1');
  });

  it('uses restoreFocusTo when provided and never restores focus to an element inside container', () => {
    const doc = new FakeDocument();
    const opener = new FakeElement('opener', doc);
    const modal = new FakeElement('modal', doc);
    const inside = new FakeElement('inside', doc);
    modal.children = [inside];

    // Even if activeElement moved inside modal before createFocusTrap ran, restoreFocusTo restores opener
    doc.activeElement = inside;
    const deactivate = createFocusTrap(modal as unknown as HTMLElement, {
      doc: doc as unknown as Document,
      restoreFocusTo: opener as unknown as HTMLElement,
    });
    expect(doc.activeElement).toBe(inside);
    deactivate();
    expect(doc.activeElement).toBe(opener);

    // If restoreFocusTo points inside container, close must not refocus the inside element
    const outside = new FakeElement('outside', doc);
    doc.activeElement = inside;
    const deactivate2 = createFocusTrap(modal as unknown as HTMLElement, {
      doc: doc as unknown as Document,
      restoreFocusTo: inside as unknown as HTMLElement,
    });
    doc.activeElement = outside;
    deactivate2();
    expect(doc.activeElement).toBe(outside);
  });
});

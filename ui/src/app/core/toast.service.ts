import { Injectable, signal } from '@angular/core';

export type ToastKind = 'info' | 'success' | 'error';

export interface Toast {
  id: number;
  message: string;
  kind: ToastKind;
}

@Injectable({ providedIn: 'root' })
export class ToastService {
  readonly toasts = signal<Toast[]>([]);
  private nextId = 1;

  show(message: string, kind: ToastKind = 'info'): void {
    const text = message.trim();
    if (!text) return;
    const id = this.nextId++;
    this.toasts.update((list) => [...list.slice(-3), { id, message: text, kind }]);
    const ttl = kind === 'error' ? 5000 : 3000;
    setTimeout(() => this.dismiss(id), ttl);
  }

  /** Copy to the clipboard and say so. */
  async copy(text: string, message: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      this.show(message, 'success');
    } catch {
      this.show('Clipboard copy failed', 'error');
    }
  }

  dismiss(id: number): void {
    this.toasts.update((list) => list.filter((t) => t.id !== id));
  }
}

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

  /** Copy to the clipboard and optionally toast on success/failure. Returns true when copied. */
  async copy(text: string, message: string, opts?: { errorMessage?: string; silentError?: boolean }): Promise<boolean> {
    try {
      await navigator.clipboard.writeText(text);
      if (message) this.show(message, 'success');
      return true;
    } catch {
      if (!opts?.silentError) {
        this.show(opts?.errorMessage ?? 'Clipboard copy failed', 'error');
      }
      return false;
    }
  }

  dismiss(id: number): void {
    this.toasts.update((list) => list.filter((t) => t.id !== id));
  }
}

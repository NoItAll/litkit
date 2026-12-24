import { Injectable, effect, signal } from '@angular/core';

export type ThemeMode = 'auto' | 'light' | 'dark';

const STORAGE_KEY = 'litkit-theme';

function readInitialMode(): ThemeMode {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === 'light' || raw === 'dark' || raw === 'auto') return raw;
  } catch {
    // Ignore storage unavailability
  }
  return 'auto';
}

@Injectable({ providedIn: 'root' })
export class ThemeService {
  readonly mode = signal<ThemeMode>(readInitialMode());

  constructor() {
    effect(() => {
      const m = this.mode();
      this.apply(m);
      try {
        localStorage.setItem(STORAGE_KEY, m);
      } catch {
        // Ignore storage errors
      }
    });
  }

  setMode(m: ThemeMode): void {
    this.mode.set(m);
  }

  cycle(): void {
    const cur = this.mode();
    const next: ThemeMode = cur === 'auto' ? 'light' : cur === 'light' ? 'dark' : 'auto';
    this.mode.set(next);
  }

  label(): string {
    const m = this.mode();
    if (m === 'light') return 'Light';
    if (m === 'dark') return 'Dark';
    return 'Auto';
  }

  private apply(m: ThemeMode): void {
    if (typeof document === 'undefined') return;
    const root = document.documentElement;
    if (m === 'auto') {
      root.removeAttribute('data-theme');
    } else {
      root.setAttribute('data-theme', m);
    }
  }
}

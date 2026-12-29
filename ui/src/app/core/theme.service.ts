import { Injectable, OnDestroy, Signal, computed, effect, signal } from '@angular/core';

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

function readSystemDark(): boolean {
  try {
    return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)').matches
      : false;
  } catch {
    return false;
  }
}

export function isThemeDark(
  theme: Pick<ThemeService, 'mode'> & Partial<Pick<ThemeService, 'isDark'>>,
): boolean {
  return typeof theme.isDark === 'function' ? theme.isDark() : theme.mode() === 'dark';
}

@Injectable({ providedIn: 'root' })
export class ThemeService implements OnDestroy {
  readonly mode = signal<ThemeMode>(readInitialMode());
  private readonly systemDark = signal<boolean>(readSystemDark());

  readonly resolvedTheme: Signal<'dark' | 'light'> = computed(() => {
    const m = this.mode();
    if (m === 'dark') return 'dark';
    if (m === 'light') return 'light';
    return this.systemDark() ? 'dark' : 'light';
  });

  readonly isDark: Signal<boolean> = computed(() => this.resolvedTheme() === 'dark');

  private mql: MediaQueryList | null = null;
  private readonly onSystemChange = (ev: MediaQueryListEvent): void => {
    this.systemDark.set(Boolean(ev.matches));
  };

  constructor() {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      try {
        this.mql = window.matchMedia('(prefers-color-scheme: dark)');
        this.systemDark.set(this.mql.matches);
        this.mql.addEventListener('change', this.onSystemChange);
      } catch {
        this.mql = null;
      }
    }
    effect(() => {
      const m = this.mode();
      const resolved = this.resolvedTheme();
      this.apply(resolved);
      try {
        localStorage.setItem(STORAGE_KEY, m);
      } catch {
        // Ignore storage errors
      }
    });
  }

  ngOnDestroy(): void {
    this.mql?.removeEventListener('change', this.onSystemChange);
    this.mql = null;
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

  private apply(resolved: 'dark' | 'light'): void {
    if (typeof document === 'undefined') return;
    document.documentElement.setAttribute('data-theme', resolved);
  }
}

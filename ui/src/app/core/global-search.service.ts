import { Injectable, computed, signal } from '@angular/core';

const WORKSPACE_EMBEDDINGS_KEY = 'litkit-search-embeddings';
const DOC_EMBEDDINGS_KEY = 'litkit-doc-search-embeddings';

function readStoredBool(key: string, fallback: boolean): boolean {
  try {
    const raw = localStorage.getItem(key);
    if (raw === '1') return true;
    if (raw === '0') return false;
  } catch {
    // Ignore storage unavailability
  }
  return fallback;
}

function writeStoredBool(key: string, value: boolean): void {
  try {
    localStorage.setItem(key, value ? '1' : '0');
  } catch {
    // Ignore storage errors
  }
}

export function formatSearchToggleLabel(
  settings: Record<string, unknown> | null | undefined,
  compact = false,
): string {
  const raw = settings?.['search_semantic_weight'];
  const w = raw === undefined || raw === null ? 0.5 : Number(raw);
  if (Number.isFinite(w) && w >= 1) return 'Embeddings only';
  return compact ? 'Hybrid (+ embeddings)' : 'Hybrid (keyword + embeddings)';
}

export function formatSearchModeLabel(mode: string): string {
  if (mode === 'hybrid') return 'Hybrid (keyword + embeddings)';
  if (mode === 'semantic') return 'Embeddings only';
  if (mode === 'lexical') return 'Keyword only';
  return mode;
}

export function formatSearchScoreTitle(
  score: unknown,
  mode: unknown,
  cosine?: unknown,
): string {
  if (score === undefined || score === null || score === '') return '';
  const s = Number(score);
  if (!Number.isFinite(s)) return '';
  const m = String(mode ?? '').toLowerCase();
  if (m === 'semantic') return `Cosine similarity: ${s.toFixed(3)}`;
  if (m === 'hybrid') {
    const hasCos = cosine !== undefined && cosine !== null && cosine !== '';
    const c = hasCos ? Number(cosine) : NaN;
    const cosPart = Number.isFinite(c) ? ` (cosine ${c.toFixed(3)})` : '';
    return `Hybrid relevance: ${s.toFixed(3)}${cosPart}`;
  }
  if (m === 'lexical') return `Keyword BM25 score: ${s.toFixed(3)}`;
  return `Score: ${s.toFixed(3)}`;
}

/** Coordinates the global workspace search modal, persisted embedding toggles, and active SourceViewers. */
@Injectable({ providedIn: 'root' })
export class GlobalSearchService {
  readonly isOpen = signal(false);
  readonly focusTick = signal(0);
  readonly workspaceEmbeddings = signal<boolean>(readStoredBool(WORKSPACE_EMBEDDINGS_KEY, true));
  readonly docEmbeddings = signal<boolean>(readStoredBool(DOC_EMBEDDINGS_KEY, false));
  private readonly activeViewerCount = signal(0);
  readonly hasActiveViewer = computed(() => this.activeViewerCount() > 0);

  open(): void {
    this.isOpen.set(true);
    this.focusTick.update((n) => n + 1);
  }

  close(): void {
    this.isOpen.set(false);
  }

  toggle(): void {
    if (this.isOpen()) this.close();
    else this.open();
  }

  setWorkspaceEmbeddings(enabled: boolean): void {
    this.workspaceEmbeddings.set(enabled);
    writeStoredBool(WORKSPACE_EMBEDDINGS_KEY, enabled);
  }

  setDocEmbeddings(enabled: boolean): void {
    this.docEmbeddings.set(enabled);
    writeStoredBool(DOC_EMBEDDINGS_KEY, enabled);
  }

  /** Register an active SourceViewer so components can detect open document viewers. */
  registerViewer(): () => void {
    let released = false;
    this.activeViewerCount.update((n) => n + 1);
    return () => {
      if (released) return;
      released = true;
      this.activeViewerCount.update((n) => Math.max(0, n - 1));
    };
  }
}

import { computed, signal } from '@angular/core';
import { ApiService } from '../core/api.service';
import {
  type ContextPageChip,
  formatLibrarySummary,
  groupContextPageChips,
  parsePageSelectionInput,
} from '../core/chat-panel-helpers';
import { formatPageRef } from '../core/page-labels';
import { type ReferenceSuggestion, fetchReferenceSuggestions } from '../core/reference-suggest';
import { ToastService } from '../core/toast.service';
import type { ChatLibCollectionOption, ChatLibSourceOption } from './chat-options-popover.component';

export interface ChatScopePickersConfig {
  api: ApiService;
  toast: ToastService;
  isDestroyed: () => boolean;
  isDocChat: () => boolean;
  isOptionsMenuOpen: () => boolean;
  closeLinkMenuIfOpen: () => void;
  getSearchLibrary: () => boolean;
  getLibraryCollections: () => string[];
  getLibrarySources: () => string[];
  getExcludeSourceId: () => string;
  getLinkedRefs: () => string[];
  getCurrentPage: () => number | null;
  getTotalPages: () => number;
  getPageLabels: () => string[];
  getAnnotations: () => Record<string, unknown>[];
  getIncludeCurrentPage: () => boolean;
  getContextPages: () => number[];
  getSelectedAnnotationIds: () => string[] | null;
  emitSearchLibrary: (enabled: boolean) => void;
  emitLibraryScope: (sel: { collections: string[]; sources: string[] }) => void;
  emitLinkedRefs: (refs: string[]) => void;
  emitIncludeCurrentPage: (enabled: boolean) => void;
  emitContextPages: (pages: number[]) => void;
  emitIncludeAnnotations: (enabled: boolean) => void;
  emitSelectedAnnotationIds: (ids: string[] | null) => void;
}

/**
 * Plain-TS Signal controller for ChatPanelComponent pickers:
 * owns library scope options & SSE invalidation, `+ Link` reference suggestions,
 * and document page / annotation context controls.
 */
export class ChatScopePickersController {
  readonly linkKinds = [
    { key: '', label: 'All' },
    { key: 'paper', label: 'Sources' },
    { key: 'finding', label: 'Findings' },
    { key: 'synth', label: 'Syntheses' },
    { key: 'rq', label: 'RQs' },
    { key: 'review', label: 'Reviews' },
    { key: 'note', label: 'Notes' },
    { key: 'collection', label: 'Collections' },
  ];

  // Page & annotation context pickers
  readonly pageRangeDraft = signal('');
  readonly annPickerOpen = signal(false);

  // Library scope picker
  readonly restrictPickerOpen = signal(false);
  readonly libScopeLoading = signal(false);
  readonly libCollectionOptions = signal<ChatLibCollectionOption[]>([]);
  readonly libSourceOptions = signal<ChatLibSourceOption[]>([]);
  readonly libSourceQuery = signal('');
  private libOptionsLoaded = false;
  private libOptionsReqSeq = 0;
  private libOptionsFailed = false;

  // + Link reference picker
  readonly linkQuery = signal('');
  readonly linkKindFilter = signal('');
  readonly linkSuggestions = signal<ReferenceSuggestion[]>([]);
  readonly linkLoading = signal(false);
  private readonly labelCache = signal<Record<string, string>>({});
  private linkTimer: ReturnType<typeof setTimeout> | null = null;
  private linkReqSeq = 0;

  readonly sortedContextPages = computed<number[]>(() => {
    const maxPg = this.cfg.getTotalPages();
    const uniq = new Set<number>();
    for (const p of this.cfg.getContextPages()) {
      if (Number.isInteger(p) && p >= 1 && (maxPg <= 0 || p <= maxPg)) uniq.add(p);
    }
    return Array.from(uniq).sort((a, b) => a - b);
  });

  readonly contextPageChips = computed<ContextPageChip[]>(() =>
    groupContextPageChips(this.sortedContextPages(), (pg) => this.formatPageChip(pg)),
  );

  readonly currentPageLabel = computed<string>(() => {
    const pg = this.cfg.getCurrentPage();
    if (!pg) return '';
    return this.formatPageChip(pg);
  });

  readonly annotationsRestricted = computed<boolean>(
    () => this.annPickerOpen() || this.cfg.getSelectedAnnotationIds() !== null,
  );

  readonly activeAnnotationsCountLabel = computed<string>(() => {
    const total = this.cfg.getAnnotations().length;
    const sel = this.cfg.getSelectedAnnotationIds();
    if (sel === null) return String(total);
    const valid = new Set(this.cfg.getAnnotations().map((a) => String(a['id'] ?? '')));
    const count = sel.filter((id) => valid.has(id)).length;
    return `${count}/${total}`;
  });

  readonly libraryRestricted = computed<boolean>(
    () => this.restrictPickerOpen() || this.cfg.getLibraryCollections().length > 0 || this.cfg.getLibrarySources().length > 0,
  );

  readonly filteredLibSources = computed<ChatLibSourceOption[]>(() => {
    const q = this.libSourceQuery().trim().toLowerCase();
    const excl = this.cfg.getExcludeSourceId().trim();
    const list = this.libSourceOptions().filter((s) => !excl || s.id !== excl);
    if (!q) return list.slice(0, 40);
    return list
      .filter((s) => s.title.toLowerCase().includes(q) || s.slug.toLowerCase().includes(q) || s.id.toLowerCase().includes(q))
      .slice(0, 40);
  });

  readonly librarySummary = computed<string>(() =>
    formatLibrarySummary({
      searchLibrary: this.cfg.getSearchLibrary(),
      collections: this.cfg.getLibraryCollections(),
      sources: this.cfg.getLibrarySources(),
      collectionOptions: this.libCollectionOptions(),
      sourceOptions: this.libSourceOptions(),
    }),
  );

  constructor(private readonly cfg: ChatScopePickersConfig) {}

  dispose(): void {
    if (this.linkTimer) {
      clearTimeout(this.linkTimer);
      this.linkTimer = null;
    }
  }

  resetForChatSwitch(): void {
    this.annPickerOpen.set(false);
    this.pageRangeDraft.set('');
    this.restrictPickerOpen.set(false);
  }

  onWorkspaceRevision(): void {
    this.libOptionsLoaded = false;
    this.libOptionsFailed = false;
    if (this.cfg.isOptionsMenuOpen() && this.cfg.isDocChat() && this.cfg.getSearchLibrary()) {
      void this.loadLibraryScopeOptions();
    }
  }

  maybeAutoLoadLibraryOptions(): void {
    if (
      this.cfg.isDocChat() &&
      this.cfg.getSearchLibrary() &&
      (this.cfg.getLibraryCollections().length > 0 || this.cfg.getLibrarySources().length > 0) &&
      !this.libOptionsLoaded &&
      !this.libScopeLoading() &&
      !this.libOptionsFailed
    ) {
      void this.loadLibraryScopeOptions();
    }
  }

  onOptionsMenuOpened(): void {
    if (this.cfg.isDocChat() && this.cfg.getSearchLibrary() && !this.libOptionsLoaded) {
      this.libOptionsFailed = false;
      void this.loadLibraryScopeOptions();
    }
  }

  // --- Page & Annotation Context ---
  formatPageChip(pg: number): string {
    const labels = this.cfg.getPageLabels();
    if (labels.length > 0) {
      return formatPageRef({ pages: this.cfg.getTotalPages(), page_labels: labels }, pg);
    }
    return `p. ${pg}`;
  }

  formatAnnotationLoc(ann: Record<string, unknown>): string {
    const pg = Number(ann['page'] ?? 0);
    if (Number.isInteger(pg) && pg >= 1) return this.formatPageChip(pg);
    const sec = String(ann['section'] ?? '').trim();
    return sec || 'Annotation';
  }

  toggleIncludeCurrentPage(): void {
    this.cfg.emitIncludeCurrentPage(!this.cfg.getIncludeCurrentPage());
  }

  pinCurrentPage(): void {
    const pg = this.cfg.getCurrentPage();
    if (!pg || pg < 1) return;
    const cur = this.sortedContextPages();
    if (cur.includes(pg)) return;
    if (cur.length >= 12) {
      this.cfg.toast.show('Up to 12 whole pages can be pinned at once — remove one first.', 'info');
      return;
    }
    const next = [...cur, pg].sort((a, b) => a - b);
    this.cfg.emitContextPages(next);
  }

  addPagesFromDraft(): void {
    const raw = this.pageRangeDraft().trim();
    if (!raw) return;
    const parsed = parsePageSelectionInput(raw, this.cfg.getTotalPages(), this.cfg.getPageLabels());
    if (parsed.length === 0) {
      this.cfg.toast.show(`Enter page numbers between 1 and ${this.cfg.getTotalPages()} (e.g. 2, 5-7)`, 'info');
      return;
    }
    const combined = Array.from(new Set([...this.sortedContextPages(), ...parsed])).sort((a, b) => a - b);
    if (combined.length > 12) {
      this.cfg.toast.show('Capped at 12 pinned pages in chat context.', 'info');
    }
    this.cfg.emitContextPages(combined.slice(0, 12));
    this.pageRangeDraft.set('');
  }

  addAllPages(): void {
    const total = Math.min(12, Math.max(0, Math.floor(this.cfg.getTotalPages())));
    if (total <= 0) return;
    this.cfg.emitContextPages(Array.from({ length: total }, (_, i) => i + 1));
  }

  removeContextPage(pg: number): void {
    this.removeContextPages([pg]);
  }

  removeContextPages(pages: readonly number[]): void {
    const drop = new Set(pages);
    this.cfg.emitContextPages(this.sortedContextPages().filter((p) => !drop.has(p)));
  }

  clearContextPages(): void {
    this.cfg.emitContextPages([]);
  }

  onToggleIncludeAnnotations(enabled: boolean): void {
    this.cfg.emitIncludeAnnotations(enabled);
    if (!enabled) {
      this.annPickerOpen.set(false);
    }
  }

  selectAllAnnotations(): void {
    this.annPickerOpen.set(false);
    if (this.cfg.getSelectedAnnotationIds() !== null) {
      this.cfg.emitSelectedAnnotationIds(null);
    }
  }

  enableSpecificAnnotations(): void {
    this.annPickerOpen.set(true);
    if (this.cfg.getSelectedAnnotationIds() === null) {
      const allIds = this.cfg.getAnnotations()
        .map((a) => String(a['id'] ?? ''))
        .filter(Boolean);
      this.cfg.emitSelectedAnnotationIds(allIds);
    }
  }

  isAnnotationSelected(annId: string): boolean {
    const sel = this.cfg.getSelectedAnnotationIds();
    if (sel === null) return true;
    return sel.includes(annId);
  }

  toggleAnnotationId(annId: string): void {
    const cur =
      this.cfg.getSelectedAnnotationIds() ??
      this.cfg.getAnnotations()
        .map((a) => String(a['id'] ?? ''))
        .filter(Boolean);
    const next = cur.includes(annId) ? cur.filter((id) => id !== annId) : [...cur, annId];
    this.cfg.emitSelectedAnnotationIds(next);
  }

  // --- Library Scope ---
  onToggleSearchLibrary(enabled: boolean): void {
    this.cfg.emitSearchLibrary(enabled);
    if (!enabled) {
      this.restrictPickerOpen.set(false);
      this.cfg.closeLinkMenuIfOpen();
    } else if (!this.libOptionsLoaded) {
      this.libOptionsFailed = false;
      void this.loadLibraryScopeOptions();
    }
  }

  setLibraryAll(): void {
    this.restrictPickerOpen.set(false);
    if (this.cfg.getLibraryCollections().length > 0 || this.cfg.getLibrarySources().length > 0) {
      this.cfg.emitLibraryScope({ collections: [], sources: [] });
    }
  }

  enableLibraryRestrict(): void {
    this.restrictPickerOpen.set(true);
    if (!this.libOptionsLoaded) {
      this.libOptionsFailed = false;
      void this.loadLibraryScopeOptions();
    }
  }

  toggleLibraryCollection(colId: string): void {
    const cur = this.cfg.getLibraryCollections();
    const next = cur.includes(colId) ? cur.filter((x) => x !== colId) : [...cur, colId];
    this.cfg.emitLibraryScope({ collections: next, sources: this.cfg.getLibrarySources() });
  }

  toggleLibrarySource(srcId: string): void {
    const cur = this.cfg.getLibrarySources();
    const next = cur.includes(srcId) ? cur.filter((x) => x !== srcId) : [...cur, srcId];
    this.cfg.emitLibraryScope({ collections: this.cfg.getLibraryCollections(), sources: next });
  }

  async loadLibraryScopeOptions(): Promise<void> {
    const seq = ++this.libOptionsReqSeq;
    this.libOptionsFailed = false;
    this.libScopeLoading.set(true);
    try {
      const [cRes, sRes] = await Promise.all([
        this.cfg.api.client.GET('/api/collections'),
        this.cfg.api.client.GET('/api/sources', { params: { query: { include_manuscripts: false } } }),
      ]);
      if (this.cfg.isDestroyed() || seq !== this.libOptionsReqSeq) return;
      if (cRes.error || sRes.error) {
        this.libOptionsFailed = true;
        return;
      }
      const cols = ((cRes.data as Record<string, unknown>[] | undefined) ?? []).map((c) => ({
        id: String(c['id'] ?? ''),
        name: String(c['name'] ?? ''),
        path: String(c['path'] ?? c['name'] ?? ''),
        totalCount: Number(c['total_count'] ?? c['source_count'] ?? 0),
      })).filter((c) => Boolean(c.id));
      const srcs = ((sRes.data as Record<string, unknown>[] | undefined) ?? [])
        .filter((s) => String(s['kind'] ?? '') !== 'manuscript')
        .map((s) => ({
          id: String(s['id'] ?? ''),
          slug: String(s['slug'] ?? ''),
          title: String(s['title'] ?? s['slug'] ?? ''),
        }))
        .filter((s) => Boolean(s.id));
      this.libCollectionOptions.set(cols);
      this.libSourceOptions.set(srcs);
      this.libOptionsLoaded = true;
    } catch {
      if (!this.cfg.isDestroyed() && seq === this.libOptionsReqSeq) {
        this.libOptionsFailed = true;
      }
    } finally {
      if (!this.cfg.isDestroyed() && seq === this.libOptionsReqSeq) {
        this.libScopeLoading.set(false);
      }
    }
  }

  // --- + Link Suggestions ---
  linkedLabel(ref: string): string {
    return this.labelCache()[ref] || ref;
  }

  onLinkQueryChange(val: string): void {
    this.linkQuery.set(val);
    if (this.linkTimer) clearTimeout(this.linkTimer);
    this.linkTimer = setTimeout(() => void this.loadLinkSuggestions(), 120);
  }

  setLinkKindFilter(kind: string): void {
    this.linkKindFilter.set(kind);
    void this.loadLinkSuggestions();
  }

  async loadLinkSuggestions(): Promise<void> {
    const seq = ++this.linkReqSeq;
    this.linkLoading.set(true);
    try {
      const res = await fetchReferenceSuggestions(this.cfg.api, {
        q: this.linkQuery().trim(),
        kind: this.linkKindFilter() || undefined,
        limit: 25,
      });
      if (this.cfg.isDestroyed() || seq !== this.linkReqSeq) return;
      if (res) {
        this.linkSuggestions.set(res.items);
        this.labelCache.update((m) => {
          const next = { ...m };
          for (const it of res.items) {
            next[it.target] = `${it.badge}: ${it.label}`;
          }
          return next;
        });
      }
    } catch {
      if (!this.cfg.isDestroyed() && seq === this.linkReqSeq) this.linkSuggestions.set([]);
    } finally {
      if (!this.cfg.isDestroyed() && seq === this.linkReqSeq) this.linkLoading.set(false);
    }
  }

  toggleLinkedRef(item: ReferenceSuggestion): void {
    this.labelCache.update((m) => ({ ...m, [item.target]: `${item.badge}: ${item.label}` }));
    const cur = this.cfg.getLinkedRefs();
    const next = cur.includes(item.target) ? cur.filter((x) => x !== item.target) : [...cur, item.target];
    this.cfg.emitLinkedRefs(next);
  }

  removeLinkedRef(ref: string): void {
    this.cfg.emitLinkedRefs(this.cfg.getLinkedRefs().filter((x) => x !== ref));
  }
}

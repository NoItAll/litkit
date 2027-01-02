import { computed, signal } from '@angular/core';
import { ApiService } from '../../core/api.service';
import {
  DEFAULT_EXTRACT_ONLY,
  SOURCE_EXTRACT_ENTRIES,
} from '../../core/extraction-types';
import { offsetToAnchorPair, validateSourceMetaDraft } from '../../core/page-labels';
import { ToastService } from '../../core/toast.service';
import { extractError, runMutation, shortModelName } from '../../core/ui-utils';
import { WorkspaceStateService } from '../../core/workspace-state.service';
import {
  DrawerKind,
  sourceAuthors,
  sourceCollections,
} from './papers-helpers';

export interface PapersManagementConfig {
  api: ApiService;
  toast: ToastService;
  ws: WorkspaceStateService;
  getSelected: () => Record<string, unknown> | null;
  getSelectedDetail: () => Record<string, unknown> | null;
  setSelectedDetail: (v: Record<string, unknown> | null) => void;
  updateSelectedDetail: (fn: (d: Record<string, unknown> | null) => Record<string, unknown> | null) => void;
  getSources: () => Record<string, unknown>[];
  updateSources: (fn: (list: Record<string, unknown>[]) => Record<string, unknown>[]) => void;
  getVisibleSelectedIds: () => string[];
  removeSelectedIds: (ids: Iterable<string>) => void;
  getActiveSlug: () => string;
  getLoadedSourceId: () => string;
  isReaderActiveFor: (sourceId: string, oldSlug?: string) => boolean;
  isTranscript: (sel: Record<string, unknown>) => boolean;
  closeSiblingMenus: () => void;
  clearRowMenu: () => void;
  clearBulkColMenu: () => void;
  loadLibrary: (includeInbox?: boolean, refreshReader?: boolean) => Promise<void>;
  refreshReaderPanels: (sourceId: string) => Promise<void>;
  backToLibrary: () => void;
  navigateSlug: (slug: string) => Promise<boolean>;
}

/**
 * Plain-TS Signal controller for source management drawers (metadata, collections, delete),
 * library bulk-delete modal, auto-naming, and the reader Extract (`/read`) popover.
 */
export class PapersManagementController {
  // Extract popover
  readonly extractOpen = signal(false);
  readonly extractFor = signal(false);
  readonly questions = signal<Record<string, unknown>[]>([]);
  extractRq = '';
  extractNewRq = '';
  readonly extractOnly = signal<Set<string>>(new Set(DEFAULT_EXTRACT_ONLY));
  private userToggledExtract = false;
  readonly extractMode = signal<'search' | 'full'>('full');
  readonly extractModel = signal('');
  readonly extractAddingCustomType = signal(false);
  readonly extractSavingCustomType = signal(false);
  readonly extractCustomTypeErr = signal('');
  extractNewCustomTypeName = '';
  extractNewCustomTypeDesc = '';

  // Drawers & bulk delete modal
  readonly drawer = signal<DrawerKind>(null);
  readonly autoNameInspectMore = signal(false);
  readonly autoNamingId = signal('');
  metaTitle = '';
  metaAuthors = '';
  metaYear = '';
  metaVenue = '';
  metaDoi = '';
  metaSlug = '';
  metaPageOffsetActive = false;
  metaPdfAnchor = 1;
  metaRefAnchor = 1;
  readonly metaError = signal('');
  readonly savingMeta = signal(false);
  readonly editColSelection = signal<Set<string>>(new Set());
  readonly suggestedCols = signal<Record<string, unknown>[]>([]);
  readonly suggestingCols = signal(false);
  readonly savingCols = signal(false);
  readonly deletePlan = signal<Record<string, unknown> | null>(null);
  readonly deletePlanError = signal('');
  readonly deleteCheckedIds = signal<Set<string>>(new Set());
  readonly deleteModalSources = signal<Record<string, unknown>[]>([]);
  readonly deleteModalPlans = signal<Record<string, Record<string, unknown>>>({});
  readonly deleteModalLoading = signal(false);
  readonly deleteModalError = signal('');
  readonly deleteModalCheckedIds = signal<Set<string>>(new Set());
  readonly deleting = signal(false);

  private suggestColsSeq = 0;
  private deletePlanSeq = 0;
  private deleteModalSeq = 0;

  readonly extractChanged = computed(() => {
    const valid = this.validExtractKeys();
    const now = new Set([...this.extractOnly()].filter((k) => valid.has(k)));
    const saved = new Set(this.extractDefaults());
    return now.size > 0 && (now.size !== saved.size || [...now].some((k) => !saved.has(k)));
  });

  readonly deleteModalItems = computed(() => {
    const plans = this.deleteModalPlans();
    const byId = new Map<string, {
      itemId: string;
      sourceSlugs: string[];
      kind: string;
      statement: string;
      owner: string;
      preTicked: boolean;
      rawOtherSourcesCount: number;
    }>();
    for (const src of this.deleteModalSources()) {
      const sid = String(src['id']);
      const dp = plans[sid];
      if (!dp) continue;
      const slug = String(dp['slug'] ?? src['slug'] ?? '');
      for (const it of this.deleteDirectItems(dp)) {
        const itemId = String(it['id']);
        const existing = byId.get(itemId);
        if (existing) {
          if (slug && !existing.sourceSlugs.includes(slug)) existing.sourceSlugs.push(slug);
          existing.preTicked = existing.preTicked || Boolean(it['pre_ticked']);
        } else {
          byId.set(itemId, {
            itemId,
            sourceSlugs: slug ? [slug] : [],
            kind: String(it['kind'] ?? ''),
            statement: String(it['statement'] ?? ''),
            owner: String(it['owner'] ?? 'agent'),
            preTicked: Boolean(it['pre_ticked']),
            rawOtherSourcesCount: Number(it['other_sources_count'] ?? 0),
          });
        }
      }
    }
    return Array.from(byId.values()).map((e) => ({
      itemId: e.itemId,
      sourceSlugs: e.sourceSlugs,
      kind: e.kind,
      statement: e.statement,
      owner: e.owner,
      preTicked: e.preTicked,
      otherSourcesCount: Math.max(0, e.rawOtherSourcesCount - Math.max(0, e.sourceSlugs.length - 1)),
    }));
  });

  readonly deleteModalStats = computed(() => {
    const plans = this.deleteModalPlans();
    let quotes = 0;
    let annotations = 0;
    let chats = 0;
    let codings = 0;
    for (const src of this.deleteModalSources()) {
      const dp = plans[String(src['id'])];
      if (!dp) continue;
      quotes += Number(dp['quotes_count'] ?? 0);
      annotations += Number(dp['annotations_count'] ?? 0);
      chats += Number(dp['chats_count'] ?? 0);
      codings += Number(dp['code_assignments_count'] ?? 0);
    }
    const humanItems = this.deleteModalItems().filter((e) => e.owner === 'human').length;
    return { quotes, annotations, chats, codings, humanItems };
  });

  constructor(private readonly cfg: PapersManagementConfig) {}

  syncSettings(settings: Record<string, unknown>): void {
    if (!this.userToggledExtract) {
      this.extractOnly.set(new Set(this.extractDefaults()));
    }
    this.autoNameInspectMore.set(Boolean(settings['auto_name_inspect_more']));
  }

  resetOnSourceChange(): void {
    this.closeExtractMenu();
    this.metaError.set('');
    this.deletePlan.set(null);
    this.deletePlanError.set('');
    this.deleteCheckedIds.set(new Set());
    this.suggestedCols.set([]);
  }

  // --- Extract Popover ---
  closeExtractMenu(): void {
    this.extractOpen.set(false);
    this.cancelExtractAddCustomType();
  }

  toggleExtractMenu(ev: Event): void {
    ev.stopPropagation();
    if (this.extractOpen()) this.closeExtractMenu();
    else this.extractOpen.set(true);
    this.cfg.closeSiblingMenus();
  }

  toggleExtractAddCustomType(): void {
    this.extractCustomTypeErr.set('');
    this.extractAddingCustomType.update((v) => !v);
  }

  cancelExtractAddCustomType(): void {
    this.extractAddingCustomType.set(false);
    this.extractCustomTypeErr.set('');
    this.extractNewCustomTypeName = '';
    this.extractNewCustomTypeDesc = '';
  }

  onExtractCustomTypeCreated(created: { slug: string }): void {
    this.toggleExtractOnly(`custom:${created.slug}`, true);
    this.cancelExtractAddCustomType();
  }

  async saveExtractInlineCustomType(): Promise<void> {
    if (!this.extractNewCustomTypeName.trim() || this.extractSavingCustomType()) return;
    this.extractSavingCustomType.set(true);
    this.extractCustomTypeErr.set('');
    try {
      const created = await this.cfg.ws.addCustomClaimType(this.extractNewCustomTypeName, this.extractNewCustomTypeDesc);
      this.onExtractCustomTypeCreated(created);
      this.cfg.toast.show(`Added custom claim type "${created.label}"`, 'success');
    } catch (e) {
      this.extractCustomTypeErr.set(extractError(e, 'Could not add custom claim type'));
    } finally {
      this.extractSavingCustomType.set(false);
    }
  }

  toggleExtractOnly(key: string, checked: boolean): void {
    this.userToggledExtract = true;
    this.extractOnly.update((set) => {
      const next = new Set(set);
      if (checked) next.add(key);
      else next.delete(key);
      return next;
    });
  }

  extractTargets(sel: Record<string, unknown>) {
    const base = SOURCE_EXTRACT_ENTRIES
      .filter((e) => !e.paperOnly || !this.cfg.isTranscript(sel))
      .map((e) => ({ key: e.extractKey, label: e.label, hint: e.extractHint }));
    const custom = this.cfg.ws.customClaimTypes().map((ct) => ({
      key: `custom:${ct.slug}`,
      label: ct.label,
      hint: ct.description || `Custom claim type (${ct.label})`,
    }));
    return [...base, ...custom];
  }

  private validExtractKeys(): Set<string> {
    return new Set<string>([
      ...SOURCE_EXTRACT_ENTRIES.map((e) => e.extractKey),
      ...this.cfg.ws.customClaimTypes().map((ct) => `custom:${ct.slug}`),
    ]);
  }

  extractDefaults(): string[] {
    const saved = (this.cfg.ws.settings()?.['extract_defaults'] as string[] | undefined) ?? [];
    const valid = this.validExtractKeys();
    const expanded = (saved.length > 0 ? saved : [...DEFAULT_EXTRACT_ONLY])
      .flatMap((k) => {
        if (k === 'claims') return ['findings', 'cited'];
        if (k === 'future-work') return ['future_work'];
        return [k];
      })
      .filter((k) => valid.has(k));
    return expanded.length > 0 ? expanded : [...DEFAULT_EXTRACT_ONLY];
  }

  saveExtractDefaults(): void {
    const allKeys = [
      ...SOURCE_EXTRACT_ENTRIES.map((e) => e.extractKey),
      ...this.cfg.ws.customClaimTypes().map((ct) => `custom:${ct.slug}`),
    ];
    const keys = allKeys.filter((k) => this.extractOnly().has(k));
    void this.cfg.ws.updateSettings({ extract_defaults: keys });
  }

  extractKeys(sel: Record<string, unknown>): string[] {
    return this.extractTargets(sel).map((t) => t.key).filter((k) => this.extractOnly().has(k));
  }

  extractModelPlaceholder(_sel?: Record<string, unknown>): string {
    const primary = this.cfg.ws.defaultModel();
    const small = this.cfg.ws.smallModel();
    if (small) return `Secondary (${shortModelName(small)})`;
    return primary ? `Primary (${shortModelName(primary)})` : 'Primary (OpenCode default)';
  }

  startExtractFor(): void {
    this.extractFor.set(true);
    this.cancelExtractAddCustomType();
    void this.loadQuestions();
  }

  private async loadQuestions(): Promise<void> {
    try {
      const res = await this.cfg.api.client.GET('/api/knowledge/items', { params: { query: { kind: 'question' } } });
      if (res.data) {
        this.questions.set(
          (res.data as Record<string, unknown>[]).filter((q) => !q['retracted'] && q['check_state'] !== 'rejected'),
        );
      }
    } catch {
      /* non-fatal; retry on next open */
    }
  }

  async runExtract(sel: Record<string, unknown>): Promise<void> {
    const parts = [String(sel['slug'])];
    if (this.extractFor()) {
      if (!this.extractRq) {
        try {
          const made = await this.cfg.api.client.POST('/api/knowledge/items', {
            body: { kind: 'question', statement: this.extractNewRq.trim() },
          });
          if (made.error) {
            this.cfg.toast.show(extractError(made.error, 'Could not save the question'), 'error');
            return;
          }
          this.extractRq = String((made.data as Record<string, unknown>)['id']);
          this.extractNewRq = '';
          await this.loadQuestions();
        } catch (err) {
          this.cfg.toast.show(extractError(err, 'Could not save the question'), 'error');
          return;
        }
      }
      parts.push(`--for ${this.extractRq}`);
    } else {
      const only = this.extractKeys(sel);
      if (only.length === 0) return;
      parts.push(`--only ${only.join(',')}`);
      if (this.extractMode() === 'full') parts.push('--full');
    }
    this.closeExtractMenu();
    const chosenModel = this.extractModel().trim();
    await runMutation({
      toast: this.cfg.toast,
      task: () =>
        this.cfg.api.client.POST('/api/jobs', {
          body: { cmd: 'read', text: parts.join(' '), model: chosenModel || null },
        }),
      okMsg: `Started /read for ${String(sel['slug'])}${chosenModel ? ` (${chosenModel})` : ''}`,
      errMsg: 'Could not start /read',
    });
  }

  // --- Management Drawers ---
  openDrawer(kind: DrawerKind, sel: Record<string, unknown>): void {
    this.cfg.closeSiblingMenus();
    this.drawer.set(kind);
    if (kind === 'meta') {
      this.metaTitle = String(sel['title'] ?? '');
      this.metaAuthors = sourceAuthors(sel).join('; ');
      this.metaYear = sel['year'] ? String(sel['year']) : '';
      this.metaVenue = String(sel['venue'] ?? '');
      this.metaDoi = String(sel['doi'] ?? '');
      this.metaSlug = String(sel['slug'] ?? '');
      const hasManualOffset = sel['page_offset'] !== null && sel['page_offset'] !== undefined;
      this.metaPageOffsetActive = hasManualOffset;
      const anchor = offsetToAnchorPair(hasManualOffset ? Number(sel['page_offset']) : null);
      this.metaPdfAnchor = anchor.pdfPage;
      this.metaRefAnchor = anchor.refPage;
      this.metaError.set('');
    } else if (kind === 'collections') {
      this.editColSelection.set(new Set(sourceCollections(sel)));
      this.suggestedCols.set([]);
    } else if (kind === 'delete') {
      this.deletePlan.set(null);
      this.deletePlanError.set('');
      this.deleteCheckedIds.set(new Set());
      void this.loadDeletePlan(String(sel['id']));
    }
  }

  setMetaPageAnchor(pdfPage: number, refPage: number): void {
    this.metaPageOffsetActive = true;
    this.metaPdfAnchor = Math.max(1, Math.floor(Number(pdfPage) || 1));
    this.metaRefAnchor = Math.max(1, Math.floor(Number(refPage) || 1));
  }

  clearMetaPageAnchor(): void {
    this.metaPageOffsetActive = false;
    this.metaPdfAnchor = 1;
    this.metaRefAnchor = 1;
  }

  async autoNameSource(src: Record<string, unknown>, inspectMore?: boolean): Promise<void> {
    const sid = String(src['id']);
    const oldSlug = String(src['slug'] ?? '');
    this.cfg.clearRowMenu();
    this.cfg.closeSiblingMenus();
    this.autoNamingId.set(sid);
    try {
      const res = await this.cfg.api.client.POST('/api/sources/{ref}/auto-name', {
        params: { path: { ref: sid } },
        body: { apply: true, inspect_more: inspectMore ?? this.autoNameInspectMore() },
      });
      if (res.error) {
        this.cfg.toast.show(extractError(res.error, 'Auto-name failed'), 'error');
        return;
      }
      const data = (res.data as Record<string, unknown> | undefined) ?? {};
      if (data['applied']) {
        const updated = (data['source'] as Record<string, unknown> | undefined) ?? null;
        this.cfg.toast.show(`Auto-named via ${String(data['method'] ?? 'page 1')}`, 'success');
        await this.cfg.loadLibrary();
        if (updated && this.cfg.isReaderActiveFor(sid, oldSlug)) {
          this.cfg.setSelectedDetail(updated);
          if (this.drawer() === 'meta') this.openDrawer('meta', updated);
          const newSlug = String(updated['slug'] ?? '');
          if (newSlug && newSlug !== this.cfg.getActiveSlug()) {
            void this.cfg.navigateSlug(newSlug);
          }
        }
      } else {
        this.cfg.toast.show('No verified bibliographic metadata found on page 1', 'info');
      }
    } catch (err) {
      this.cfg.toast.show(extractError(err, 'Auto-name failed'), 'error');
    } finally {
      if (this.autoNamingId() === sid) this.autoNamingId.set('');
    }
  }

  async saveMetadata(sel: Record<string, unknown>): Promise<void> {
    const sid = String(sel['id']);
    const oldSlug = String(sel['slug'] ?? '');
    const title = this.metaTitle.trim();
    if (!title) {
      this.metaError.set('Title cannot be empty.');
      return;
    }
    const validated = validateSourceMetaDraft({
      year: this.metaYear,
      authors: this.metaAuthors,
      pages: Number(sel['pages'] || 0),
      existingPageOffset: sel['page_offset'],
      pageOffsetActive: this.metaPageOffsetActive,
      pdfAnchor: this.metaPdfAnchor,
      refAnchor: this.metaRefAnchor,
    });
    if (!validated.ok) {
      this.metaError.set(validated.error);
      return;
    }
    this.metaError.set('');
    const { year: yr, authors, pageOffset, clearPageOffset } = validated;
    const rawYear = this.metaYear.trim();
    const newSlug = this.metaSlug.trim();
    this.savingMeta.set(true);
    try {
      const metaBody = {
        title,
        authors,
        year: yr,
        clear_year: !rawYear,
        venue: this.metaVenue.trim(),
        doi: this.metaDoi.trim(),
        ...(pageOffset !== undefined ? { page_offset: pageOffset } : {}),
        clear_page_offset: clearPageOffset,
      };
      const mRes = await this.cfg.api.client.PATCH('/api/sources/{ref}/meta', {
        params: { path: { ref: sid } },
        body: metaBody,
      });
      if (mRes.error) {
        const msg = extractError(mRes.error, 'Metadata update failed');
        if (this.cfg.isReaderActiveFor(sid, oldSlug)) this.metaError.set(msg);
        this.cfg.toast.show(msg, 'error');
        return;
      }
      let slugRenamed = false;
      let effectiveSlug = newSlug;
      let renamedData: Record<string, unknown> | null = null;
      if (newSlug && newSlug !== oldSlug) {
        const rRes = await this.cfg.api.client.POST('/api/sources/{ref}/rename', {
          params: { path: { ref: sid } },
          body: { slug: newSlug },
        });
        if (rRes.error) {
          const msg = extractError(rRes.error, 'Slug rename failed');
          if (this.cfg.isReaderActiveFor(sid, oldSlug)) this.metaError.set(msg);
          this.cfg.toast.show(msg, 'error');
          await this.cfg.loadLibrary();
          await this.cfg.refreshReaderPanels(sid);
          return;
        }
        slugRenamed = true;
        renamedData = rRes.data && typeof rRes.data === 'object' ? (rRes.data as Record<string, unknown>) : null;
        effectiveSlug = String(renamedData?.['slug'] ?? newSlug) || newSlug;
      }
      if (slugRenamed) {
        this.cfg.updateSources((list) =>
          list.map((s) => (String(s['id']) === sid ? { ...s, ...(renamedData ?? {}), slug: effectiveSlug } : s)),
        );
        if (this.cfg.isReaderActiveFor(sid, oldSlug)) {
          const det = this.cfg.getSelectedDetail();
          if (det && String(det['id']) === sid) {
            this.cfg.updateSelectedDetail((d) => (d ? { ...d, ...(renamedData ?? {}), slug: effectiveSlug } : d));
          }
          await this.cfg.navigateSlug(effectiveSlug);
        }
      }
      await this.cfg.loadLibrary();
      await this.cfg.refreshReaderPanels(sid);
      if (this.cfg.isReaderActiveFor(sid, oldSlug) || (slugRenamed && this.cfg.getActiveSlug() === effectiveSlug)) {
        this.drawer.set(null);
      }
      this.cfg.toast.show('Metadata saved', 'success');
    } catch (err) {
      const msg = extractError(err, 'Metadata update failed');
      if (this.cfg.isReaderActiveFor(sid, oldSlug)) this.metaError.set(msg);
      this.cfg.toast.show(msg, 'error');
    } finally {
      this.savingMeta.set(false);
    }
  }

  toggleEditCol(name: string, checked: boolean): void {
    this.editColSelection.update((set) => {
      const next = new Set(set);
      if (checked) next.add(name);
      else next.delete(name);
      return next;
    });
  }

  async suggestCollections(sel: Record<string, unknown>): Promise<void> {
    const startId = String(sel['id'] ?? '');
    const seq = ++this.suggestColsSeq;
    this.suggestingCols.set(true);
    try {
      const res = await this.cfg.api.client.GET('/api/sources/{ref}/suggest-collections', {
        params: { path: { ref: startId } },
      });
      if (seq !== this.suggestColsSeq || String(this.cfg.getSelected()?.['id'] ?? '') !== startId) return;
      if (res.data) {
        const list = res.data as Record<string, unknown>[];
        this.suggestedCols.set(list);
        if (list.length === 0) this.cfg.toast.show('No matching collections suggested', 'info');
      } else if (res.error) {
        this.cfg.toast.show(extractError(res.error, 'Could not suggest collections'), 'error');
      }
    } catch (err) {
      if (seq === this.suggestColsSeq && String(this.cfg.getSelected()?.['id'] ?? '') === startId) {
        this.cfg.toast.show(extractError(err, 'Could not suggest collections'), 'error');
      }
    } finally {
      if (seq === this.suggestColsSeq) this.suggestingCols.set(false);
    }
  }

  async saveSourceCollections(sel: Record<string, unknown>): Promise<void> {
    const sid = String(sel['id']);
    const oldSlug = String(sel['slug'] ?? '');
    await runMutation({
      busy: this.savingCols,
      toast: this.cfg.toast,
      task: () =>
        this.cfg.api.client.PUT('/api/sources/{ref}/collections', {
          params: { path: { ref: sid } },
          body: { collections: Array.from(this.editColSelection()) },
        }),
      okMsg: 'Collections updated',
      errMsg: 'Could not save collections',
      onSuccess: async () => {
        if (this.cfg.isReaderActiveFor(sid, oldSlug)) this.drawer.set(null);
        await this.cfg.loadLibrary();
      },
    });
  }

  // --- Delete Plan Drawer & Bulk Delete Modal ---
  retryDeletePlan(sel: Record<string, unknown>): void {
    this.deletePlan.set(null);
    this.deletePlanError.set('');
    void this.loadDeletePlan(String(sel['id']));
  }

  private async loadDeletePlan(sourceId: string): Promise<void> {
    const seq = ++this.deletePlanSeq;
    this.deletePlanError.set('');
    try {
      const res = await this.cfg.api.client.GET('/api/sources/{ref}/delete-plan', { params: { path: { ref: sourceId } } });
      if (seq !== this.deletePlanSeq || this.cfg.getLoadedSourceId() !== sourceId) return;
      if (res.error || !res.data) {
        this.deletePlanError.set(extractError(res.error, 'Could not load delete impact plan.'));
        return;
      }
      const dp = res.data as Record<string, unknown>;
      this.deletePlan.set(dp);
      const items = this.deleteDirectItems(dp);
      this.deleteCheckedIds.set(new Set(items.filter((it) => Boolean(it['pre_ticked'])).map((it) => String(it['id']))));
    } catch (err) {
      if (seq !== this.deletePlanSeq || this.cfg.getLoadedSourceId() !== sourceId) return;
      this.deletePlanError.set(extractError(err, 'Could not load delete impact plan.'));
    }
  }

  deleteDirectItems(dp: Record<string, unknown>): Record<string, unknown>[] {
    return (dp['direct_items'] as Record<string, unknown>[] | undefined) ?? [];
  }

  toggleDeleteItem(id: string, checked: boolean): void {
    this.deleteCheckedIds.update((set) => {
      const next = new Set(set);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  openDeleteSelected(): void {
    const ids = new Set(this.cfg.getVisibleSelectedIds());
    const targets = this.cfg.getSources().filter((s) => ids.has(String(s['id'])));
    if (targets.length === 0) return;
    void this.openDeleteModal(targets);
  }

  async openDeleteModal(targets: Record<string, unknown>[]): Promise<void> {
    if (targets.length === 0) return;
    const seq = ++this.deleteModalSeq;
    this.cfg.clearRowMenu();
    this.cfg.clearBulkColMenu();
    this.deleteModalSources.set(targets);
    this.deleteModalPlans.set({});
    this.deleteModalCheckedIds.set(new Set());
    this.deleteModalError.set('');
    this.deleteModalLoading.set(true);
    try {
      const results = await Promise.all(
        targets.map(async (src) => {
          const sid = String(src['id']);
          const title = String(src['title'] ?? src['slug'] ?? sid);
          try {
            const res = await this.cfg.api.client.GET('/api/sources/{ref}/delete-plan', { params: { path: { ref: sid } } });
            return {
              sid,
              title,
              plan: (res.data as Record<string, unknown> | undefined) ?? null,
              failed: Boolean(res.error || !res.data),
            };
          } catch {
            return { sid, title, plan: null, failed: true };
          }
        }),
      );
      if (seq !== this.deleteModalSeq || this.deleteModalSources().length === 0) return;
      const planMap: Record<string, Record<string, unknown>> = {};
      const preTicked = new Set<string>();
      const failedTitles: string[] = [];
      for (const r of results) {
        if (r.failed || !r.plan) {
          failedTitles.push(r.title);
          continue;
        }
        planMap[r.sid] = r.plan;
        for (const it of this.deleteDirectItems(r.plan)) {
          if (Boolean(it['pre_ticked'])) preTicked.add(String(it['id']));
        }
      }
      this.deleteModalPlans.set(planMap);
      this.deleteModalCheckedIds.set(preTicked);
      if (failedTitles.length > 0) {
        this.deleteModalError.set(
          `Could not load delete impact plan for ${failedTitles.join(', ')}. Close and retry before deleting.`,
        );
      }
    } catch (err) {
      if (seq !== this.deleteModalSeq || this.deleteModalSources().length === 0) return;
      this.deleteModalError.set(extractError(err, 'Could not load delete impact plan. Close and retry before deleting.'));
    } finally {
      if (seq === this.deleteModalSeq) this.deleteModalLoading.set(false);
    }
  }

  closeDeleteModal(): void {
    if (this.deleting()) return;
    ++this.deleteModalSeq;
    this.deleteModalSources.set([]);
    this.deleteModalPlans.set({});
    this.deleteModalCheckedIds.set(new Set());
    this.deleteModalError.set('');
    this.deleteModalLoading.set(false);
  }

  toggleDeleteModalItem(id: string, checked: boolean): void {
    this.deleteModalCheckedIds.update((set) => {
      const next = new Set(set);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  setDeleteModalPreset(preset: 'ai' | 'all' | 'none'): void {
    if (preset === 'none') {
      this.deleteModalCheckedIds.set(new Set());
      return;
    }
    const items = this.deleteModalItems();
    const ids = preset === 'all'
      ? items.map((e) => e.itemId)
      : items.filter((e) => e.preTicked).map((e) => e.itemId);
    this.deleteModalCheckedIds.set(new Set(ids));
  }

  async confirmDeleteModal(): Promise<void> {
    const targets = this.deleteModalSources();
    if (targets.length === 0 || this.deleteModalLoading() || this.deleteModalError()) return;
    const plans = this.deleteModalPlans();
    if (targets.some((src) => !plans[String(src['id'])])) {
      this.deleteModalError.set('Delete impact plan could not be loaded for all selected sources. Close and retry.');
      this.cfg.toast.show('Could not load delete plan for all selected sources', 'error');
      return;
    }
    this.deleting.set(true);
    const checked = this.deleteModalCheckedIds();
    const deletedIds: string[] = [];
    let failed = 0;
    let firstErr = '';
    try {
      for (const src of targets) {
        const sid = String(src['id']);
        const dp = plans[sid];
        const itemIds = dp
          ? this.deleteDirectItems(dp).map((it) => String(it['id'])).filter((id) => checked.has(id))
          : [];
        try {
          const res = await this.cfg.api.client.DELETE('/api/sources/{ref}', {
            params: { path: { ref: sid }, query: { delete_items: itemIds.join(',') } },
          });
          if (res.error) {
            failed += 1;
            if (!firstErr) firstErr = extractError(res.error, 'Delete failed');
          } else {
            deletedIds.push(sid);
          }
        } catch (err) {
          failed += 1;
          if (!firstErr) firstErr = extractError(err, 'Delete failed');
        }
      }
      if (deletedIds.length > 0) this.cfg.removeSelectedIds(deletedIds);
      await this.cfg.loadLibrary();
      this.deleteModalSources.set([]);
      this.deleteModalPlans.set({});
      this.deleteModalCheckedIds.set(new Set());
      if (failed > 0 && deletedIds.length === 0) {
        this.cfg.toast.show(firstErr || 'Delete failed', 'error');
      } else if (failed > 0) {
        this.cfg.toast.show(`Deleted ${deletedIds.length}, failed ${failed}${firstErr ? `: ${firstErr}` : ''}`, 'error');
      } else if (targets.length === 1) {
        this.cfg.toast.show(`Deleted "${String(targets[0]['slug'])}"`, 'info');
      } else {
        this.cfg.toast.show(`Deleted ${deletedIds.length} sources`, 'info');
      }
    } finally {
      this.deleting.set(false);
    }
  }

  async confirmDeleteSource(sel: Record<string, unknown>): Promise<void> {
    this.deleting.set(true);
    try {
      const sid = String(sel['id']);
      const ids = Array.from(this.deleteCheckedIds());
      const res = await this.cfg.api.client.DELETE('/api/sources/{ref}', {
        params: { path: { ref: sid }, query: { delete_items: ids.join(',') } },
      });
      if (res.error) {
        this.cfg.toast.show(extractError(res.error, 'Delete failed'), 'error');
        return;
      }
      this.cfg.removeSelectedIds([sid]);
      this.cfg.toast.show(`Deleted "${String(sel['slug'])}"`, 'info');
      this.drawer.set(null);
      await this.cfg.loadLibrary();
      this.cfg.backToLibrary();
    } catch (err) {
      this.cfg.toast.show(extractError(err, 'Delete failed'), 'error');
    } finally {
      this.deleting.set(false);
    }
  }
}

import { computed, signal } from '@angular/core';
import { ApiService, UploadError } from '../../core/api.service';
import { ToastService } from '../../core/toast.service';
import { asRecord, extractError, runMutation } from '../../core/ui-utils';
import {
  CitationViewMode,
  filterVerifiableCitationIds,
  isCitationVerifiable,
} from './grading-helpers';

export interface GradingCitationsConfig {
  api: ApiService;
  toast: ToastService;
  getActiveSlug: () => string;
  getDossierSwitchSeq: () => number;
  getDossierData: () => Record<string, unknown> | null;
  getActiveDossierRef: () => string;
  loadDossier: (slug: string, background?: boolean) => Promise<void>;
}

/**
 * Plain-TS Signal controller for the Grading Citations audit tab:
 * owns citation inventory loading, preset selection, scan/rematch/verify jobs,
 * quote-mismatch dismissal, and batch missing-paper PDF upload.
 */
export class GradingCitationsController {
  readonly citationsData = signal<Record<string, unknown> | null>(null);
  readonly citBusy = signal(false);
  readonly scanVerifyBusy = signal(false);
  readonly verifyingCitations = signal(false);
  readonly citView = signal<CitationViewMode>('refs');
  readonly citFilter = signal('');
  readonly selectedCitationIds = signal<Set<string>>(new Set());
  readonly citDragOver = signal(false);
  readonly citUploadingPapers = signal(false);
  readonly citUploadStatus = signal('');
  readonly presetSection = signal('');
  readonly dismissedMismatchIds = signal<Set<string>>(new Set());
  readonly dismissingMismatchId = signal('');

  private loadSeq = 0;
  private mutationSeq = 0;
  private presetSeq = 0;

  readonly citationSummary = computed<Record<string, unknown>>(() => {
    return (
      (this.citationsData()?.['summary'] as Record<string, unknown> | undefined) ??
      (this.cfg.getDossierData()?.['citation_summary'] as Record<string, unknown> | undefined) ??
      {}
    );
  });

  readonly citationTotal = computed(() => Number(this.citationSummary()['total_occurrences'] ?? 0));
  readonly citationRefs = computed(() => (this.citationsData()?.['references'] as Record<string, unknown>[] | undefined) ?? []);
  readonly citationOccurrences = computed(() => (this.citationsData()?.['occurrences'] as Record<string, unknown>[] | undefined) ?? []);
  readonly selectedVerifiableIds = computed(() =>
    filterVerifiableCitationIds(this.selectedCitationIds(), this.citationOccurrences()),
  );
  readonly citationAnomalies = computed(() => (this.citationsData()?.['anomalies'] as Record<string, unknown>[] | undefined) ?? []);
  readonly citationSections = computed(() => (this.citationSummary()['sections'] as string[] | undefined) ?? []);

  readonly filteredCitationRefs = computed(() => {
    const q = this.citFilter().trim().toLowerCase();
    if (!q) return this.citationRefs();
    return this.citationRefs().filter((r) =>
      `${r['ref_key'] ?? ''} ${r['ref_text'] ?? ''} ${r['matched_title'] ?? ''}`.toLowerCase().includes(q),
    );
  });

  readonly filteredCitationOccurrences = computed(() => {
    const q = this.citFilter().trim().toLowerCase();
    if (!q) return this.citationOccurrences();
    return this.citationOccurrences().filter((o) =>
      `${o['ref_key'] ?? ''} ${o['citing_text'] ?? ''} ${o['section'] ?? ''} ${o['matched_slug'] ?? ''}`
        .toLowerCase()
        .includes(q),
    );
  });

  constructor(private readonly cfg: GradingCitationsConfig) {}

  reset(): void {
    ++this.loadSeq;
    ++this.mutationSeq;
    ++this.presetSeq;
    this.citBusy.set(false);
    this.scanVerifyBusy.set(false);
    this.verifyingCitations.set(false);
    this.citFilter.set('');
    this.presetSection.set('');
    this.dismissedMismatchIds.set(new Set());
    this.dismissingMismatchId.set('');
    this.citationsData.set(null);
    this.selectedCitationIds.set(new Set());
  }

  clearData(): void {
    ++this.loadSeq;
    this.citationsData.set(null);
  }

  async loadCitations(slug: string, apiRef = ''): Promise<void> {
    const seq = ++this.loadSeq;
    const ref = apiRef || this.cfg.getActiveDossierRef() || slug;
    try {
      const res = await this.cfg.api.client.GET('/api/dossiers/{ref}/citations', { params: { path: { ref } } });
      if (seq !== this.loadSeq || this.cfg.getActiveSlug() !== slug) return;
      if (res.data) {
        const d = res.data as Record<string, unknown>;
        this.citationsData.set(d);
        this.pruneSelectedCitations(d);
      }
    } catch {
      // Non-fatal; retried on next refresh
    }
  }

  private pruneSelectedCitations(data: Record<string, unknown>): void {
    const occs = (data['occurrences'] as Record<string, unknown>[] | undefined) ?? [];
    const valid = new Set(occs.filter((o) => isCitationVerifiable(o)).map((o) => String(o['id'])));
    this.selectedCitationIds.update((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (valid.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }

  async scanAndVerifyCitations(): Promise<void> {
    if (this.scanVerifyBusy() || this.citBusy()) return;
    const slug = this.cfg.getActiveSlug();
    const ref = this.cfg.getActiveDossierRef();
    if (!ref) return;
    this.scanVerifyBusy.set(true);
    try {
      const scanned = await this.scanCitations();
      if (!scanned || this.cfg.getActiveSlug() !== slug) return;
      const selRes = await this.cfg.api.client.POST('/api/dossiers/{ref}/citations/select', {
        params: { path: { ref } },
        body: { preset: 'all_in_library', count: 50, section: null, only_in_library: true, unverified_only: true },
      });
      if (this.cfg.getActiveSlug() !== slug) return;
      if (selRes.error) {
        this.cfg.toast.show(extractError(selRes.error, 'Could not select citations'), 'error');
        return;
      }
      const ids = (((selRes.data as Record<string, unknown> | undefined)?.['citation_ids'] as string[] | undefined) ?? []).map(String);
      this.selectedCitationIds.set(new Set(ids));
      if (ids.length === 0) {
        this.cfg.toast.show('No unverified in-library citations to check', 'info');
        return;
      }
      await this.verifySelectedCitations();
    } catch (err) {
      this.cfg.toast.show(extractError(err, 'Could not scan and verify citations'), 'error');
    } finally {
      this.scanVerifyBusy.set(false);
    }
  }

  async scanCitations(): Promise<boolean> {
    const slug = this.cfg.getActiveSlug();
    const ref = this.cfg.getActiveDossierRef();
    if (!ref) return false;
    const seq = ++this.loadSeq;
    const mutSeq = ++this.mutationSeq;
    this.citBusy.set(true);
    try {
      const res = await this.cfg.api.client.POST('/api/dossiers/{ref}/citations/scan', { params: { path: { ref } } });
      if (res.error) {
        if (this.cfg.getActiveSlug() === slug) this.cfg.toast.show(extractError(res.error, 'Citation scan failed'), 'error');
        return false;
      }
      if (res.data && this.cfg.getActiveSlug() === slug && seq >= this.loadSeq) {
        const d = res.data as Record<string, unknown>;
        this.citationsData.set(d);
        this.pruneSelectedCitations(d);
        this.cfg.toast.show('Citation inventory rescanned', 'success');
      } else if (this.cfg.getActiveSlug() === slug) {
        this.cfg.toast.show('Citation inventory rescanned', 'success');
      }
      return true;
    } catch (err) {
      if (this.cfg.getActiveSlug() === slug) this.cfg.toast.show(extractError(err, 'Citation scan failed'), 'error');
      return false;
    } finally {
      if (mutSeq === this.mutationSeq) this.citBusy.set(false);
    }
  }

  async rematchCitations(): Promise<void> {
    const slug = this.cfg.getActiveSlug();
    const ref = this.cfg.getActiveDossierRef();
    if (!ref) return;
    const seq = ++this.loadSeq;
    const mutSeq = ++this.mutationSeq;
    this.citBusy.set(true);
    try {
      const res = await this.cfg.api.client.POST('/api/dossiers/{ref}/citations/rematch', { params: { path: { ref } } });
      if (res.error) {
        if (this.cfg.getActiveSlug() === slug) this.cfg.toast.show(extractError(res.error, 'Citation rematch failed'), 'error');
        return;
      }
      if (res.data && this.cfg.getActiveSlug() === slug && seq >= this.loadSeq) {
        const d = res.data as Record<string, unknown>;
        this.citationsData.set(d);
        this.pruneSelectedCitations(d);
        this.cfg.toast.show('Citations rematched against Research library', 'success');
      } else if (this.cfg.getActiveSlug() === slug) {
        this.cfg.toast.show('Citations rematched against Research library', 'success');
      }
    } catch (err) {
      if (this.cfg.getActiveSlug() === slug) this.cfg.toast.show(extractError(err, 'Citation rematch failed'), 'error');
    } finally {
      if (mutSeq === this.mutationSeq) this.citBusy.set(false);
    }
  }

  async applyCitationPreset(
    preset: 'spot_check' | 'high_risk' | 'core_refs' | 'section' | 'all_in_library',
    count: number,
    section?: string,
  ): Promise<void> {
    const slug = this.cfg.getActiveSlug();
    const ref = this.cfg.getActiveDossierRef();
    if (!ref) return;
    const seq = ++this.presetSeq;
    const res = await this.cfg.api.client.POST('/api/dossiers/{ref}/citations/select', {
      params: { path: { ref } },
      body: { preset, count, section: section ?? null, only_in_library: true, unverified_only: true },
    });
    if (seq !== this.presetSeq || this.cfg.getActiveSlug() !== slug) return;
    if (res.error) {
      this.cfg.toast.show(extractError(res.error, 'Could not apply citation preset'), 'error');
      return;
    }
    if (res.data) {
      const d = res.data as Record<string, unknown>;
      const ids = ((d['citation_ids'] as string[] | undefined) ?? []).map(String);
      this.selectedCitationIds.set(new Set(ids));
      this.cfg.toast.show(`Selected ${ids.length} citation occurrence(s)`, ids.length ? 'success' : 'info');
    }
  }

  onSelectPresetSection(sec: string): void {
    this.presetSection.set(sec);
    if (sec) void this.applyCitationPreset('section', 30, sec);
  }

  clearSelectedCitations(): void { this.selectedCitationIds.set(new Set()); }
  isRefVerifiable(r: Record<string, unknown>): boolean { return isCitationVerifiable(r); }
  isOccVerifiable(o: Record<string, unknown>): boolean { return isCitationVerifiable(o); }

  toggleCitationId(id: string, checked: boolean): void {
    const occ = this.citationOccurrences().find((o) => String(o['id']) === id);
    if (checked && !isCitationVerifiable(occ)) return;
    this.selectedCitationIds.update((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  isRefSelected(r: Record<string, unknown>): boolean {
    if (!isCitationVerifiable(r)) return false;
    const ids = (r['occurrence_ids'] as string[] | undefined) ?? [];
    if (!ids.length) return false;
    const sel = this.selectedCitationIds();
    return ids.every((id) => sel.has(String(id)));
  }

  isRefIndeterminate(r: Record<string, unknown>): boolean {
    if (!isCitationVerifiable(r)) return false;
    const ids = (r['occurrence_ids'] as string[] | undefined) ?? [];
    if (ids.length <= 1) return false;
    const sel = this.selectedCitationIds();
    const count = ids.filter((id) => sel.has(String(id))).length;
    return count > 0 && count < ids.length;
  }

  toggleRefSelection(r: Record<string, unknown>, checked: boolean): void {
    if (checked && !isCitationVerifiable(r)) return;
    const ids = (r['occurrence_ids'] as string[] | undefined) ?? [];
    this.selectedCitationIds.update((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (checked) next.add(String(id));
        else next.delete(String(id));
      }
      return next;
    });
  }

  isCitationMismatchActive(o: Record<string, unknown>): boolean {
    if (o['quote_match'] !== 'mismatch') return false;
    if (o['finding_verdict'] === 'supported') return false;
    return !this.dismissedMismatchIds().has(String(o['id'] ?? ''));
  }

  async dismissQuoteMismatch(o: Record<string, unknown>): Promise<void> {
    const citId = String(o['id'] ?? '');
    const ev = asRecord(this.cfg.getDossierData()?.['evaluation'], { allowArray: true }) ?? {};
    const evalId = String(ev['id'] ?? '');
    const startSlug = this.cfg.getActiveSlug();
    if (!citId || !evalId || this.dismissingMismatchId()) return;
    this.dismissingMismatchId.set(citId);
    try {
      const payload: Record<string, unknown> = { citation_id: citId };
      if (o['page']) payload['page'] = Number(o['page']);
      if (o['line_no']) payload['line'] = Number(o['line_no']);
      if (typeof o['citing_text'] === 'string' && o['citing_text'].trim()) {
        payload['claim_quote'] = o['citing_text'].trim();
      }
      if (o['matched_source_id']) payload['cited_source_id'] = String(o['matched_source_id']);
      await runMutation({
        toast: this.cfg.toast,
        task: () =>
          this.cfg.api.client.POST('/api/evaluations/{ref}/findings', {
            params: { path: { ref: evalId } },
            body: {
              category: 'cited_claims',
              verdict_kind: 'supported',
              payload,
              comment: 'Quote mismatch warning dismissed',
            },
          }),
        okMsg: 'Quote mismatch warning dismissed',
        errMsg: 'Could not dismiss quote mismatch',
        onSuccess: async () => {
          if (this.cfg.getActiveSlug() !== startSlug) return;
          this.dismissedMismatchIds.update((prev) => {
            const next = new Set(prev);
            next.add(citId);
            return next;
          });
          if (startSlug) await this.cfg.loadDossier(startSlug, true);
        },
      });
    } finally {
      if (this.dismissingMismatchId() === citId) this.dismissingMismatchId.set('');
    }
  }

  async verifySelectedCitations(): Promise<void> {
    if (this.verifyingCitations()) return;
    const ref = this.cfg.getActiveDossierRef();
    const ids = this.selectedVerifiableIds();
    if (!ref || ids.length === 0) return;
    this.verifyingCitations.set(true);
    try {
      const prefix = `--manuscript ${ref} --only citations --citations `;
      const batches: string[][] = [];
      let cur: string[] = [];
      let curLen = prefix.length;
      for (const id of ids) {
        const addLen = (cur.length > 0 ? 1 : 0) + id.length;
        if (cur.length > 0 && (cur.length >= 28 || curLen + addLen > 480)) {
          batches.push(cur);
          cur = [id];
          curLen = prefix.length + id.length;
        } else {
          cur.push(id);
          curLen += addLen;
        }
      }
      if (cur.length > 0) batches.push(cur);

      let started = 0;
      let queuedCount = 0;
      let failed = 0;
      let firstErr = '';
      for (const batch of batches) {
        const text = prefix + batch.join(',');
        const res = await this.cfg.api.client.POST('/api/jobs', { body: { cmd: 'verify', text } });
        if (res.error) {
          failed += 1;
          if (!firstErr) firstErr = extractError(res.error, 'Could not start citation audit');
        } else {
          started += 1;
          queuedCount += batch.length;
        }
      }
      if (failed > 0 && started === 0) {
        this.cfg.toast.show(firstErr || 'Could not start citation audit', 'error');
        return;
      }
      if (failed > 0) {
        this.cfg.toast.show(`Queued ${queuedCount}/${ids.length} citation(s) (${failed} batch failed: ${firstErr})`, 'error');
        return;
      }
      this.cfg.toast.show(
        batches.length > 1
          ? `Verifying ${queuedCount} selected citation(s) in ${started} batches`
          : `Verifying ${queuedCount} selected citation(s)`,
        'success',
      );
    } finally {
      this.verifyingCitations.set(false);
    }
  }

  onCitBatchUpload(ev: Event): void {
    const input = ev.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = '';
    if (files.length > 0) void this.uploadMissingPapersBatch(files);
  }

  async uploadMissingPapersBatch(files: File[]): Promise<void> {
    const startSlug = this.cfg.getActiveSlug();
    const switchSeq = this.cfg.getDossierSwitchSeq();
    const ref = this.cfg.getActiveDossierRef();
    if (!startSlug || !ref || files.length === 0 || this.citUploadingPapers()) return;
    const isSameDossier = () =>
      this.cfg.getActiveSlug() === startSlug && this.cfg.getDossierSwitchSeq() === switchSeq;
    this.citUploadingPapers.set(true);
    let added = 0;
    let duplicates = 0;
    let failed = 0;
    let firstErr = '';
    try {
      for (let i = 0; i < files.length; i += 1) {
        const file = files[i];
        if (!file.name.toLowerCase().endsWith('.pdf')) {
          failed += 1;
          if (!firstErr) firstErr = `${file.name}: only .pdf files can be added as cited papers`;
          continue;
        }
        if (isSameDossier()) {
          this.citUploadStatus.set(
            files.length > 1 ? `Uploading ${i + 1} of ${files.length}: ${file.name}…` : `Uploading ${file.name}…`,
          );
        }
        try {
          await this.cfg.api.uploadSource(file, 'paper', {});
          added += 1;
        } catch (err) {
          if (err instanceof UploadError && err.duplicate) {
            duplicates += 1;
          } else {
            failed += 1;
            if (!firstErr) firstErr = `${file.name}: ${err instanceof Error ? err.message : 'upload failed'}`;
          }
        }
      }
      if (added > 0 || duplicates > 0) {
        const sameBeforeRematch = isSameDossier();
        if (sameBeforeRematch) this.citUploadStatus.set('Rematching citations…');
        const seq = sameBeforeRematch ? ++this.loadSeq : -1;
        const rematchRes = await this.cfg.api.client.POST('/api/dossiers/{ref}/citations/rematch', {
          params: { path: { ref } },
        });
        if (rematchRes.data && isSameDossier() && seq === this.loadSeq) {
          const d = rematchRes.data as Record<string, unknown>;
          this.citationsData.set(d);
          this.pruneSelectedCitations(d);
        }
      }
      const bits: string[] = [];
      if (added > 0) bits.push(`Added ${added} PDF${added === 1 ? '' : 's'}`);
      if (duplicates > 0) bits.push(`${duplicates} already in library`);
      if (failed > 0) bits.push(`${failed} failed${firstErr ? ` (${firstErr})` : ''}`);
      if (bits.length > 0) {
        this.cfg.toast.show(bits.join(' · '), failed > 0 && added === 0 ? 'error' : 'success');
      }
    } finally {
      this.citUploadingPapers.set(false);
      this.citUploadStatus.set('');
    }
  }

  async uploadMissingPaper(ev: Event, _ref: Record<string, unknown>): Promise<void> {
    const input = ev.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    await this.uploadMissingPapersBatch([file]);
  }
}

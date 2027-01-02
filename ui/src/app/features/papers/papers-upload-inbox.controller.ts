import { signal } from '@angular/core';
import { ApiService, UploadError } from '../../core/api.service';
import { ToastService } from '../../core/toast.service';
import { extractError, runMutation } from '../../core/ui-utils';
import { WorkspaceStateService } from '../../core/workspace-state.service';
import {
  InboxDraft,
  SourceKind,
  UploadSummary,
  buildInboxFileBody,
  resolveUploadCollections,
} from './papers-helpers';

export interface PapersUploadInboxConfig {
  api: ApiService;
  toast: ToastService;
  ws: WorkspaceStateService;
  getAllCollections: () => Record<string, unknown>[];
  loadLibrary: (includeInbox?: boolean, refreshReader?: boolean) => Promise<void>;
}

/**
 * Plain-TS Signal controller for source uploads, inbox staging, auto-naming tracking,
 * and filing/removing staged inbox items.
 */
export class PapersUploadInboxController {
  readonly inbox = signal<Record<string, unknown>[]>([]);
  readonly dragOver = signal(false);
  readonly uploading = signal(false);
  readonly uploadStatus = signal('');
  readonly uploadKind = signal<SourceKind>('paper');
  readonly stageToInbox = signal(false);
  private userToggledStage = false;
  readonly duplicateNotice = signal<{ title: string; slug: string } | null>(null);
  readonly uploadSummary = signal<UploadSummary | null>(null);
  readonly autoNamingActive = signal(false);
  private autoNamingJobId = '';
  private readonly completedJobIds = new Set<string>();

  readonly inboxBusy = signal(false);
  readonly inboxRowBusy = signal('');
  readonly expandedInboxId = signal('');
  private readonly inboxDrafts = signal<Record<string, InboxDraft>>({});

  uploadCollectionsText = '';
  uploadStudyText = '';

  constructor(private readonly cfg: PapersUploadInboxConfig) {}

  syncSettings(settings: Record<string, unknown>): void {
    if (!this.userToggledStage) this.stageToInbox.set(Boolean(settings['auto_name_on_upload']));
  }

  reconcileAutoNamingJobs(jobs: Record<string, unknown>[]): void {
    if (!this.autoNamingActive()) return;
    const trackedId = this.autoNamingJobId;
    const match = trackedId ? jobs.find((j) => String(j['id'] ?? '') === trackedId) : undefined;
    const st = match ? String(match['status'] ?? '') : '';
    if (st === 'done' || st === 'error' || st === 'stopped') {
      this.finishAutoNaming();
    }
  }

  handleJobEvent(jobId: string, ev: Record<string, unknown>): void {
    const et = String(ev['t'] ?? '');
    const isTerminal = et === 'done' || et === 'error' || et === 'stopped';
    if (!isTerminal) return;
    if (jobId) {
      this.completedJobIds.add(jobId);
      if (this.completedJobIds.size > 64) {
        const oldest = this.completedJobIds.values().next().value;
        if (oldest) this.completedJobIds.delete(oldest);
      }
    }
    if (!this.autoNamingActive()) return;
    if (this.autoNamingJobId && jobId !== this.autoNamingJobId) return;
    this.finishAutoNaming();
  }

  private finishAutoNaming(): void {
    this.autoNamingActive.set(false);
    this.autoNamingJobId = '';
    this.uploadSummary.update((u) => (u && u.autoNamingRunning ? { ...u, autoNamingRunning: false } : u));
    void this.cfg.loadLibrary(true);
  }

  applyInboxItems(items: Record<string, unknown>[]): void {
    this.inbox.set(items);
    this.pruneInboxDrafts(items);
    if (items.length === 0 && this.autoNamingActive()) {
      this.autoNamingActive.set(false);
      this.autoNamingJobId = '';
    }
  }

  private pruneInboxDrafts(items: readonly Record<string, unknown>[]): void {
    const valid = new Set(items.map((it) => String(it['inbox_id'] ?? '')).filter(Boolean));
    this.inboxDrafts.update((prev) => {
      const keys = Object.keys(prev);
      if (!keys.some((k) => !valid.has(k))) return prev;
      const next: typeof prev = {};
      for (const k of keys) {
        if (valid.has(k)) next[k] = prev[k];
      }
      return next;
    });
  }

  private isJobTerminal(jobId: string): boolean {
    if (this.completedJobIds.has(jobId)) return true;
    const jobs = typeof this.cfg.ws.jobs === 'function' ? this.cfg.ws.jobs() : [];
    const match = jobs.find((j) => String(j['id'] ?? '') === jobId);
    const st = match ? String(match['status'] ?? '') : '';
    return st === 'done' || st === 'error' || st === 'stopped';
  }

  onStageToggle(checked: boolean): void {
    this.userToggledStage = true;
    this.stageToInbox.set(checked);
  }

  onFileSelect(ev: Event): void {
    const input = ev.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = '';
    if (files.length > 0) void this.uploadFiles(files);
  }

  async uploadFiles(files: File[]): Promise<void> {
    this.uploading.set(true);
    this.duplicateNotice.set(null);
    this.uploadSummary.set(null);
    const { resolved: cols, newNames } = resolveUploadCollections(this.uploadCollectionsText, this.cfg.getAllCollections());
    let addedCount = 0;
    let stagedCount = 0;
    let autoNamingRunning = false;
    let autoNamingJobId = '';
    const warnings: UploadSummary['warnings'] = [];
    const failures: UploadSummary['failures'] = [];
    try {
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        if (!/\.(pdf|txt|md)$/i.test(file.name)) {
          failures.push({ filename: file.name, reason: 'only PDF, .txt, and .md files are supported' });
          continue;
        }
        this.uploadStatus.set(`Uploading ${i + 1}/${files.length}: ${file.name}…`);
        const inferredKind: SourceKind = /\.(txt|md)$/i.test(file.name) ? 'transcript' : this.uploadKind();
        try {
          const res = await this.cfg.api.uploadSource(file, inferredKind, {
            stage: this.stageToInbox(),
            collections: cols.length > 0 ? cols : undefined,
            study: inferredKind === 'transcript' && this.uploadStudyText.trim() ? this.uploadStudyText.trim() : undefined,
          });
          if (this.stageToInbox() || res['staged']) {
            stagedCount += 1;
            const job = res['auto_naming_job'] as Record<string, unknown> | null | undefined;
            if (job && typeof job === 'object') {
              autoNamingRunning = true;
              if (job['id']) autoNamingJobId = String(job['id']);
            }
            const inb = res['inbox'] as Record<string, unknown> | undefined;
            if (inferredKind === 'paper' && inb && !String(inb['page1_excerpt'] ?? '').trim()) {
              warnings.push({ filename: file.name, text: 'no text extracted from page 1 (scanned PDF?)' });
            }
          } else {
            addedCount += 1;
            const hasNoText =
              inferredKind === 'paper' &&
              (res['has_body'] === false || Number(res['pages'] ?? 1) === 0 || res['empty_text'] === true || Number(res['text_chars'] ?? 1) === 0);
            if (hasNoText) {
              warnings.push({
                filename: file.name,
                text: 'no text could be read from this PDF (scanned?)',
                slug: res['slug'] ? String(res['slug']) : undefined,
              });
            }
          }
        } catch (err) {
          if (err instanceof UploadError && err.duplicate) {
            const ex = err.existing;
            const exTitle = String(ex?.['title'] ?? file.name);
            const exSlug = String(ex?.['slug'] ?? ex?.['id'] ?? '');
            failures.push({
              filename: file.name,
              reason: `already in library as "${exTitle}"`,
              duplicateSlug: exSlug || undefined,
              duplicateTitle: exTitle,
            });
            if (exSlug) this.duplicateNotice.set({ title: exTitle, slug: exSlug });
          } else {
            const reason = err instanceof Error ? err.message : 'upload failed';
            failures.push({ filename: file.name, reason });
          }
        }
      }
      if (autoNamingRunning && autoNamingJobId && this.isJobTerminal(autoNamingJobId)) {
        autoNamingRunning = false;
      }
      if (autoNamingRunning) {
        this.autoNamingJobId = autoNamingJobId;
        this.autoNamingActive.set(true);
      }
      if (addedCount > 0 || stagedCount > 0 || warnings.length > 0 || failures.length > 0) {
        this.uploadSummary.set({
          added: addedCount,
          staged: stagedCount,
          autoNamingRunning,
          autoNamingJobId,
          newCollections: (addedCount > 0 || stagedCount > 0) ? newNames : [],
          warnings,
          failures,
        });
      }
      if (failures.length > 0) {
        const failPreview = failures.slice(0, 3).map((f) => `${f.filename} (${f.reason})`).join('; ');
        const more = failures.length > 3 ? ` +${failures.length - 3} more` : '';
        const okPrefix = addedCount > 0 ? `Added ${addedCount}. ` : (stagedCount > 0 ? `Staged ${stagedCount}. ` : '');
        this.cfg.toast.show(`${okPrefix}Not added: ${failPreview}${more}`, 'error');
      } else if (stagedCount > 0) {
        this.cfg.toast.show(
          autoNamingRunning
            ? `Staged ${stagedCount} file(s) — auto-naming running in background`
            : `Staged ${stagedCount} file(s) into Inbox`,
          'success',
        );
      } else if (addedCount > 0) {
        this.cfg.toast.show(
          warnings.length > 0
            ? `Added ${addedCount} source(s) (${warnings.length} with no extracted text)`
            : `Added ${addedCount} source(s) to Library`,
          warnings.length > 0 ? 'info' : 'success',
        );
      }
      if (addedCount > 0 || stagedCount > 0) {
        await this.cfg.loadLibrary();
      }
    } finally {
      this.uploading.set(false);
      this.uploadStatus.set('');
    }
  }

  inboxDraft(item: Record<string, unknown>): InboxDraft {
    const id = String(item['inbox_id']);
    const existing = this.inboxDrafts()[id];
    if (existing) return existing;
    const sugg = (item['suggested_meta'] as Record<string, unknown> | undefined) ?? {};
    return {
      title: String(item['title'] || sugg['title'] || ''),
      year: sugg['year'] ? String(sugg['year']) : '',
      slug: String(item['slug'] || ''),
    };
  }

  updateInboxDraft(item: Record<string, unknown>, field: keyof InboxDraft, val: string): void {
    const id = String(item['inbox_id']);
    const cur = this.inboxDraft(item);
    this.inboxDrafts.update((m) => ({ ...m, [id]: { ...cur, [field]: val } }));
  }

  toggleInboxPreview(id: string): void {
    this.expandedInboxId.update((cur) => (cur === id ? '' : id));
  }

  async runInbox(fileNames: boolean): Promise<void> {
    this.inboxBusy.set(true);
    try {
      if (fileNames) {
        const items = [...this.inbox()];
        let filedCount = 0;
        const errors: Array<{ filename: string; reason: string }> = [];
        for (const item of items) {
          const id = String(item['inbox_id']);
          const filename = String(item['filename'] || id);
          try {
            const res = await this.cfg.api.client.POST('/api/inbox/{inbox_id}/file', {
              params: { path: { inbox_id: id } },
              body: buildInboxFileBody(item, this.inboxDraft(item)),
            });
            if (res.error) errors.push({ filename, reason: extractError(res.error, 'could not be filed') });
            else filedCount += 1;
          } catch (err) {
            errors.push({ filename, reason: extractError(err, 'could not be filed') });
          }
        }
        await this.cfg.loadLibrary();
        if (errors.length > 0) {
          const detail = errors.map((e) => `${e.filename} (${e.reason})`).join('; ');
          this.cfg.toast.show(`Filed ${filedCount}. Not filed: ${detail}`, 'error');
        } else {
          this.cfg.toast.show(`Filed ${filedCount} item${filedCount === 1 ? '' : 's'} into Library`, 'success');
        }
        return;
      }
      const res = await this.cfg.api.client.POST('/api/inbox/run', { body: { file_names: false } });
      if (res.error) {
        this.cfg.toast.show(extractError(res.error, 'Inbox action failed'), 'error');
        return;
      }
      const data = (res.data as Record<string, unknown> | undefined) ?? {};
      const errs = (data['errors'] as Record<string, unknown>[] | undefined) ?? [];
      if (errs.length > 0) {
        const filedLen = (data['filed'] as unknown[] | undefined)?.length ?? 0;
        const detail = errs.map((e) => `${String(e['filename'] ?? e['inbox_id'] ?? 'file')} (${String(e['error'] ?? 'failed')})`).join('; ');
        this.cfg.toast.show(`Filed ${filedLen}. Not filed: ${detail}`, 'error');
      } else {
        const jobId = data['id'] ?? data['job_id'] ?? (data['job'] as Record<string, unknown> | undefined)?.['id'];
        const jobIdStr = jobId ? String(jobId) : '';
        if (!jobIdStr || !this.isJobTerminal(jobIdStr)) {
          this.autoNamingJobId = jobIdStr;
          this.autoNamingActive.set(true);
        }
        this.cfg.toast.show('Started /inbox auto-naming job in background', 'success');
      }
      await this.cfg.loadLibrary();
    } catch (err) {
      this.cfg.toast.show(extractError(err, 'Inbox action failed'), 'error');
    } finally {
      this.inboxBusy.set(false);
    }
  }

  async fileInboxItem(item: Record<string, unknown>): Promise<void> {
    const id = String(item['inbox_id']);
    this.inboxRowBusy.set(id);
    try {
      await runMutation({
        toast: this.cfg.toast,
        task: () =>
          this.cfg.api.client.POST('/api/inbox/{inbox_id}/file', {
            params: { path: { inbox_id: id } },
            body: buildInboxFileBody(item, this.inboxDraft(item)),
          }),
        okMsg: 'Filed into Library',
        errMsg: 'Could not file item',
        onSuccess: async () => {
          await this.cfg.loadLibrary();
        },
      });
    } finally {
      this.inboxRowBusy.set('');
    }
  }

  async removeInboxItem(id: string): Promise<void> {
    this.inboxRowBusy.set(id);
    try {
      const res = await this.cfg.api.client.DELETE('/api/inbox/{inbox_id}', { params: { path: { inbox_id: id } } });
      if (res.error) {
        this.cfg.toast.show(extractError(res.error, 'Remove failed'), 'error');
        return;
      }
      this.cfg.toast.show('Removed from Inbox', 'info');
      await this.cfg.loadLibrary();
    } catch (err) {
      this.cfg.toast.show(extractError(err, 'Remove failed'), 'error');
    } finally {
      this.inboxRowBusy.set('');
    }
  }
}

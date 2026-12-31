import { Component, inject, input, output, signal } from '@angular/core';
import { ApiService } from '../core/api.service';
import { ToastService } from '../core/toast.service';
import { extractError } from '../core/ui-utils';
import { isPermissionToolError } from '../core/chat-panel-helpers';

export function formatJobLiveEvent(ev: Record<string, unknown>): { msg: string; clear: boolean } {
  const t = String(ev['t'] ?? '');
  if (t === 'tool') {
    const tool = String(ev['tool'] ?? 'tool');
    if (Boolean(ev['permission_denied']) || isPermissionToolError(ev)) {
      return { msg: `${tool} (permission denied)`, clear: false };
    }
    return { msg: `${tool} (${String(ev['status'] ?? 'running')})`, clear: false };
  }
  if (t === 'permission') return { msg: 'Waiting for permission…', clear: false };
  if (t === 'permission-done') {
    const decision = String(ev['decision'] ?? '').trim().toLowerCase();
    const rejected =
      ['reject', 'rejected', 'deny', 'denied'].includes(decision) || Boolean(ev['permission_denied']);
    return rejected ? { msg: 'Permission denied', clear: false } : { msg: '', clear: true };
  }
  if (t === 'progress') {
    const msg = String(ev['message'] ?? '').trim();
    return { msg, clear: false };
  }
  if (t === 'retry') return { msg: `Retrying… ${String(ev['message'] ?? '')}`.trim(), clear: false };
  if (t === 'warn') return { msg: `⚠ ${String(ev['message'] ?? '')}`, clear: false };
  if (t === 'error') return { msg: String(ev['message'] ?? 'Error'), clear: false };
  if (t === 'delta' || t === 'text') return { msg: 'Writing…', clear: false };
  if (t === 'done' || t === 'stopped') return { msg: '', clear: true };
  return { msg: '', clear: false };
}

export function formatUndoError(raw: string): string {
  const clean = (raw || '').trim();
  if (/^Cannot undo:\s*human revision #\d+ modified\s+/i.test(clean)) {
    return 'You edited or approved work from this job, so it can no longer be undone as a whole.';
  }
  return clean || 'Could not undo this job because later changes depend on it.';
}

@Component({
  selector: 'lk-jobs-list',
  standalone: true,
  template: `
    @if (undoError()) {
      <div class="alert warn row between mb-xs" role="alert">
        <span>{{ undoError() }}</span>
        <button type="button" class="ghost sm" (click)="undoError.set('')">Dismiss</button>
      </div>
    }
    @if (jobs().length === 0) {
      <div class="empty" [class.compact-empty]="compact()">{{ emptyText() }}</div>
    } @else {
      <div class="job-list" [class.compact]="compact()">
        @for (j of jobs(); track String(j['id'])) {
          <div class="job-row row between">
            <div class="row grow minw0 job-info">
              <span class="job-cmd">/{{ j['cmd'] }}</span>
              @if (j['args_text']) {
                <span class="muted job-args">{{ j['args_text'] }}</span>
              }
              @if (j['status'] === 'running' && liveStatus(String(j['id']))) {
                <span class="muted job-live">· {{ liveStatus(String(j['id'])) }}</span>
              }
            </div>
            <div class="row nowrap job-actions">
              @let permErrs = jobPermissionErrors(j);
              @if (permErrs.length > 0) {
                <span class="chip perm-err-chip" [title]="jobPermissionTooltip(j)">
                  {{ permErrs.length }} permission {{ permErrs.length === 1 ? 'error' : 'errors' }}
                </span>
              }
              <span class="chip" [class.running-chip]="j['status'] === 'running'">{{ j['status'] }}</span>
              @if (j['status'] === 'running') {
                <button type="button" class="danger sm" (click)="stopJob(String(j['id']))">Stop</button>
              } @else if (isJobUndone(j)) {
                <span class="chip">undone</span>
              } @else if (canUndoJob(j)) {
                @if (confirmUndoJobId() === String(j['id'])) {
                  <span class="muted undo-confirm-text">Undo job changes?</span>
                  <button
                    type="button"
                    class="danger sm"
                    [disabled]="undoingJobId() === String(j['id'])"
                    (click)="undoJob(j)"
                  >
                    {{ undoingJobId() === String(j['id']) ? 'Undoing…' : 'Confirm undo' }}
                  </button>
                  <button
                    type="button"
                    class="ghost sm"
                    [disabled]="undoingJobId() === String(j['id'])"
                    (click)="confirmUndoJobId.set('')"
                  >
                    Cancel
                  </button>
                } @else {
                  <button
                    type="button"
                    class="ghost sm"
                    [disabled]="Boolean(undoingJobId())"
                    (click)="confirmUndoJobId.set(String(j['id']))"
                  >
                    Undo
                  </button>
                }
              }
            </div>
          </div>
        }
      </div>
    }
  `,
  styles: [`
    .mb-xs { margin-bottom: 0.45rem; }
    .minw0 { min-width: 0; }
    .nowrap { flex-wrap: nowrap; }
    .alert.between { flex-wrap: nowrap; gap: 0.75rem; }
    .alert.between > span { flex: 1 1 0; min-width: 0; }
    .alert.between > button { flex-shrink: 0; }
    .compact-empty { padding: 0.45rem 0; font-size: 0.82rem; }
    .job-list { display: flex; flex-direction: column; }
    .job-row {
      padding: 0.45rem 0;
      border-top: 1px solid var(--border);
      gap: 0.4rem 0.65rem;
      align-items: center;
      flex-wrap: wrap;
    }
    .job-row:first-child { border-top: 0; padding-top: 0; }
    .job-list.compact .job-row { padding: 0.35rem 0; font-size: 0.82rem; }
    .job-info { gap: 0.35rem; align-items: baseline; flex-wrap: wrap; }
    .job-cmd { font-weight: 600; font-size: 0.84rem; }
    .job-args { font-size: 0.8rem; word-break: break-word; }
    .job-live { font-size: 0.78rem; }
    .job-actions { margin-left: auto; gap: 0.3rem; }
    .running-chip { background: var(--accent-soft); color: var(--accent); border-color: transparent; }
    .perm-err-chip {
      background: var(--danger-bg);
      color: var(--danger-fg);
      border-color: var(--danger);
      font-weight: 600;
    }
    .undo-confirm-text { font-size: 0.78rem; }
  `],
})
export class JobsListComponent {
  private readonly api = inject(ApiService);
  private readonly toast = inject(ToastService);

  readonly String = String;
  readonly Boolean = Boolean;

  readonly jobs = input<Record<string, unknown>[]>([]);
  readonly liveMap = input<Record<string, string>>({});
  readonly emptyText = input('No background jobs yet.');
  readonly compact = input(false);
  readonly changed = output<void>();

  readonly confirmUndoJobId = signal('');
  readonly undoingJobId = signal('');
  readonly undoneJobIds = signal<Set<string>>(new Set());
  readonly undoError = signal('');

  liveStatus(id: string): string {
    return this.liveMap()[id] ?? '';
  }

  jobPermissionErrors(j: Record<string, unknown>): Record<string, unknown>[] {
    const tools = j['tools'];
    if (!Array.isArray(tools)) return [];
    return tools.filter(
      (t): t is Record<string, unknown> =>
        Boolean(t && typeof t === 'object' && isPermissionToolError(t as Record<string, unknown>)),
    );
  }

  jobPermissionTooltip(j: Record<string, unknown>): string {
    const errs = this.jobPermissionErrors(j);
    if (errs.length === 0) return '';
    return errs
      .map((t) => {
        const name = String(t['tool'] ?? 'tool');
        const detail = String(t['title'] ?? '').trim();
        return detail ? `${name}: ${detail}` : name;
      })
      .join('\n');
  }

  isJobUndone(j: Record<string, unknown>): boolean {
    return Boolean(j['undone']) || this.undoneJobIds().has(String(j['id'] ?? ''));
  }

  canUndoJob(j: Record<string, unknown>): boolean {
    if (String(j['status'] ?? '') === 'running') return false;
    if (this.isJobUndone(j)) return false;
    const sid = String(j['session_id'] ?? '').trim();
    if (!sid) return false;
    if (j['open_revisions'] !== undefined && Number(j['open_revisions']) <= 0) return false;
    return true;
  }

  async undoJob(j: Record<string, unknown>): Promise<void> {
    const jid = String(j['id'] ?? '');
    const sid = String(j['session_id'] ?? '').trim();
    if (!jid || !sid || this.undoingJobId()) return;
    this.undoingJobId.set(jid);
    this.undoError.set('');
    try {
      const res = await this.api.client.POST('/api/undo', {
        body: { session_ids: [sid] },
      });
      if (res.error) {
        const msg = formatUndoError(extractError(res.error, 'Undo refused'));
        this.undoError.set(msg);
        this.confirmUndoJobId.set('');
        this.toast.show(msg, 'error');
        return;
      }
      const undone = (res.data?.['undone_revisions'] as unknown[] | undefined)?.length ?? 0;
      this.confirmUndoJobId.set('');
      this.undoneJobIds.update((prev) => new Set([...prev, jid]));
      this.toast.show(
        undone > 0 ? `Undid ${undone} recorded ${undone === 1 ? 'change' : 'changes'}` : 'Job changes undone',
        'success',
      );
      this.changed.emit();
    } catch (err) {
      const msg = formatUndoError(extractError(err, 'Undo failed'));
      this.undoError.set(msg);
      this.confirmUndoJobId.set('');
      this.toast.show(msg, 'error');
    } finally {
      this.undoingJobId.set('');
    }
  }

  async stopJob(id: string): Promise<void> {
    try {
      const res = await this.api.client.POST('/api/jobs/{job_id}/stop', {
        params: { path: { job_id: id } },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Stop failed'), 'error');
        return;
      }
      this.toast.show('Job stopped', 'info');
      this.changed.emit();
    } catch (err) {
      this.toast.show(extractError(err, 'Stop failed'), 'error');
    }
  }
}

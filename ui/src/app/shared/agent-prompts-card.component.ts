import { Component, computed, inject, input, signal } from '@angular/core';
import { ApiService } from '../core/api.service';
import { ToastService } from '../core/toast.service';
import { extractError } from '../core/ui-utils';
import { WorkspaceStateService } from '../core/workspace-state.service';

interface QuestionField {
  name: string;
  label: string;
  description: string;
  multiple: boolean;
  options: Array<{ value: string; label: string; description: string }>;
}

@Component({
  selector: 'lk-agent-prompts-card',
  standalone: true,
  template: `
    @if (hasPrompts()) {
      <section class="card input-card" [class.compact]="compact()" aria-label="Needs Your Input">
        <div class="row between section-head">
          <h2>Needs Your Input</h2>
          <span class="chip">{{ totalCount() }} waiting</span>
        </div>

        @for (p of permissions(); track permId(p)) {
          <div class="input-item">
            <div class="row between input-item-head">
              <div class="stack-xs">
                <div class="row">
                  <span class="chip warn-chip">Permission</span>
                  <strong>{{ permAction(p) }}</strong>
                  @if (permResource(p)) {
                    <span class="mono muted">{{ permResource(p) }}</span>
                  }
                </div>
                @if (permReason(p)) {
                  <p class="muted input-reason">{{ permReason(p) }}</p>
                }
              </div>
              <div class="row">
                <button
                  type="button"
                  class="primary sm"
                  [disabled]="busyId() === permId(p)"
                  (click)="replyPerm(p, 'once')"
                >
                  Allow once
                </button>
                <button
                  type="button"
                  class="danger sm"
                  [disabled]="busyId() === permId(p)"
                  (click)="replyPerm(p, 'reject')"
                >
                  Deny
                </button>
              </div>
            </div>
            <div class="deny-row">
              <input
                type="text"
                class="deny-input"
                [value]="denyReason(permId(p))"
                (input)="setDenyReason(permId(p), $any($event.target).value)"
                placeholder="Optional deny note to agent…"
                aria-label="Optional deny reason"
              />
            </div>
          </div>
        }

        @for (q of questions(); track questionId(q)) {
          <div class="input-item">
            <div class="row between mb-xs input-item-head">
              <div class="row">
                <span class="chip accent-chip">Question</span>
                <strong>{{ questionTitle(q) }}</strong>
              </div>
              <button
                type="button"
                class="ghost sm"
                [disabled]="busyId() === questionId(q)"
                (click)="dismissQuestion(q)"
              >
                Dismiss
              </button>
            </div>

            <div class="question-fields">
              @for (f of questionFields(q); track f.name) {
                <div class="q-field">
                  <div class="q-label">{{ f.label }}</div>
                  @if (f.description) {
                    <div class="muted q-desc">{{ f.description }}</div>
                  }
                  @if (f.options.length > 0) {
                    <div class="row q-options">
                      @for (opt of f.options; track opt.value) {
                        <button
                          type="button"
                          class="pill"
                          [class.active]="isOptionSelected(questionId(q), f.name, opt.value)"
                          [title]="opt.description || opt.label"
                          (click)="toggleOption(questionId(q), f.name, opt.value, f.multiple)"
                        >
                          {{ opt.label }}
                        </button>
                      }
                    </div>
                  }
                  <input
                    type="text"
                    class="q-text-input"
                    [value]="fieldText(questionId(q), f.name)"
                    (input)="setFieldText(questionId(q), f.name, $any($event.target).value)"
                    [placeholder]="f.options.length > 0 ? 'Or type a custom answer…' : 'Type your answer…'"
                    [attr.aria-label]="f.label"
                  />
                </div>
              }
            </div>

            <div class="row q-actions">
              <button
                type="button"
                class="primary sm"
                [disabled]="busyId() === questionId(q)"
                (click)="sendQuestionAnswer(q)"
              >
                Send answer
              </button>
            </div>
          </div>
        }
      </section>
    }
  `,
  styles: [`
    .input-card {
      border-left: 3px solid var(--warn-fg);
      background: var(--surface);
    }
    .input-card.compact {
      padding: 0.65rem 0.75rem;
      margin-bottom: 0.55rem;
    }
    .input-card.compact h2 { font-size: 0.92rem; }
    .section-head { margin-bottom: 0.65rem; gap: 0.5rem 0.75rem; align-items: center; }
    .section-head h2 { margin: 0; }
    .section-head > .chip { flex-shrink: 0; margin-left: auto; }
    .mb-xs { margin-bottom: 0.45rem; }
    .stack-xs { display: flex; flex-direction: column; gap: 0.25rem; }
    .input-item {
      padding: 0.65rem 0;
      border-top: 1px solid var(--border);
    }
    .input-item:first-of-type { border-top: 0; padding-top: 0; }
    .input-item-head { flex-wrap: wrap; align-items: flex-start; gap: 0.45rem 0.75rem; }
    .input-item-head > :first-child { flex: 1 1 180px; min-width: 0; }
    .input-item-head > :last-child { flex: 0 0 auto; flex-wrap: nowrap; margin-left: auto; }
    .input-reason { margin: 0.15rem 0 0; font-size: 0.84rem; }
    .warn-chip { background: var(--warn-bg); color: var(--warn-fg); border-color: transparent; }
    .accent-chip { background: var(--accent-soft); color: var(--accent); border-color: transparent; }
    .deny-row { margin-top: 0.4rem; }
    .deny-input { width: 100%; max-width: 420px; min-height: 30px; font-size: 0.82rem; }
    .question-fields { display: flex; flex-direction: column; gap: 0.6rem; margin: 0.45rem 0 0.6rem; }
    .q-field { display: flex; flex-direction: column; gap: 0.3rem; }
    .q-label { font-weight: 550; font-size: 0.86rem; }
    .q-desc { font-size: 0.79rem; }
    .q-options { gap: 0.35rem; flex-wrap: wrap; }
    .q-text-input { width: 100%; max-width: 520px; min-height: 30px; font-size: 0.84rem; }
    .q-actions { justify-content: flex-start; }
  `],
})
export class AgentPromptsCardComponent {
  private readonly api = inject(ApiService);
  private readonly toast = inject(ToastService);
  private readonly ws = inject(WorkspaceStateService);

  readonly permissions = input<Record<string, unknown>[]>([]);
  readonly questions = input<Record<string, unknown>[]>([]);
  readonly compact = input(false);

  readonly busyId = signal('');
  private readonly denyReasons = signal<Record<string, string>>({});
  private readonly qSelections = signal<Record<string, string[]>>({});
  private readonly qTexts = signal<Record<string, string>>({});

  readonly totalCount = computed(() => this.permissions().length + this.questions().length);
  readonly hasPrompts = computed(() => this.totalCount() > 0);

  permId(p: Record<string, unknown>): string {
    return String(p['id'] ?? '');
  }

  permAction(p: Record<string, unknown>): string {
    return String(p['action'] ?? p['tool'] ?? p['permission'] ?? 'Permission request');
  }

  permResource(p: Record<string, unknown>): string {
    const multi = p['patterns'] ?? p['resources'];
    if (Array.isArray(multi)) {
      const joined = multi.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).filter(Boolean).join(', ');
      if (joined) return joined;
    } else if (typeof multi === 'string' && multi.trim()) {
      return multi.trim();
    }
    const res = p['resource'] ?? p['path'] ?? p['pattern'] ?? '';
    if (Array.isArray(res)) {
      return res.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).filter(Boolean).join(', ');
    }
    return typeof res === 'string' ? res : res ? JSON.stringify(res) : '';
  }

  permReason(p: Record<string, unknown>): string {
    return String(p['reason'] ?? p['description'] ?? p['title'] ?? '');
  }

  denyReason(pid: string): string {
    return this.denyReasons()[pid] ?? '';
  }

  setDenyReason(pid: string, val: string): void {
    this.denyReasons.update((m) => ({ ...m, [pid]: val }));
  }

  private async runAgentAction(
    id: string,
    fallbackErr: string,
    successMsg: string,
    request: () => Promise<{ error?: unknown }>,
    successKind: 'success' | 'info' = 'success',
  ): Promise<void> {
    this.busyId.set(id);
    try {
      const res = await request();
      if (res.error) {
        this.toast.show(extractError(res.error, fallbackErr), 'error');
        return;
      }
      this.toast.show(successMsg, successKind);
      await this.ws.refreshAgent();
    } catch (err) {
      this.toast.show(extractError(err, fallbackErr), 'error');
    } finally {
      if (this.busyId() === id) this.busyId.set('');
    }
  }

  async replyPerm(p: Record<string, unknown>, decision: 'once' | 'reject'): Promise<void> {
    const sid = String(p['sessionID'] ?? p['session_id'] ?? '');
    const pid = this.permId(p);
    if (!sid || !pid) return;
    const note = decision === 'reject' ? this.denyReason(pid).trim() : '';
    await this.runAgentAction(
      pid,
      'Permission reply failed',
      decision === 'reject' ? 'Permission denied' : 'Permission granted',
      () =>
        this.api.client.POST('/api/agent/permissions/{sid}/{pid}/reply', {
          params: { path: { sid, pid } },
          body: { decision, message: note || null },
        }),
    );
  }

  questionId(q: Record<string, unknown>): string {
    return String(q['id'] ?? '');
  }

  questionTitle(q: Record<string, unknown>): string {
    return String(q['title'] || q['prompt'] || q['header'] || 'Agent question');
  }

  questionFields(q: Record<string, unknown>): QuestionField[] {
    const raw = (q['fields'] as Record<string, unknown>[] | undefined) ?? [];
    if (raw.length === 0) {
      return [
        {
          name: 'q0',
          label: String(q['question'] || q['description'] || 'Your answer'),
          description: '',
          multiple: false,
          options: [],
        },
      ];
    }
    return raw.map((f, idx) => {
      const name = String(f['name'] || f['id'] || `q${idx}`);
      const label = String(f['label'] || f['question'] || f['title'] || name);
      const description = String(f['description'] || '');
      const ftype = String(f['type'] || '').toLowerCase();
      const multiple = Boolean(f['multiple']) || ftype === 'multiselect' || ftype === 'checkbox' || ftype === 'multi';
      const rawOpts = (f['options'] as unknown[] | undefined) ?? [];
      const options = rawOpts
        .map((o) => {
          if (typeof o === 'string') return { value: o, label: o, description: '' };
          if (o && typeof o === 'object') {
            const obj = o as Record<string, unknown>;
            const val = String(obj['value'] ?? obj['label'] ?? '');
            const lbl = String(obj['label'] ?? obj['value'] ?? '');
            return { value: val, label: lbl, description: String(obj['description'] ?? '') };
          }
          return null;
        })
        .filter((x): x is { value: string; label: string; description: string } => Boolean(x && x.value));
      return { name, label, description, multiple, options };
    });
  }

  private qKey(fid: string, fieldName: string): string {
    return `${fid}::${fieldName}`;
  }

  isOptionSelected(fid: string, fieldName: string, value: string): boolean {
    return (this.qSelections()[this.qKey(fid, fieldName)] ?? []).includes(value);
  }

  toggleOption(fid: string, fieldName: string, value: string, multiple: boolean): void {
    const key = this.qKey(fid, fieldName);
    this.qSelections.update((m) => {
      const cur = m[key] ?? [];
      if (multiple) {
        const next = cur.includes(value) ? cur.filter((v) => v !== value) : [...cur, value];
        return { ...m, [key]: next };
      }
      const next = cur.includes(value) ? [] : [value];
      return { ...m, [key]: next };
    });
  }

  fieldText(fid: string, fieldName: string): string {
    return this.qTexts()[this.qKey(fid, fieldName)] ?? '';
  }

  setFieldText(fid: string, fieldName: string, val: string): void {
    const key = this.qKey(fid, fieldName);
    this.qTexts.update((m) => ({ ...m, [key]: val }));
  }

  async sendQuestionAnswer(q: Record<string, unknown>): Promise<void> {
    const sid = String(q['sessionID'] ?? q['session_id'] ?? '');
    const fid = this.questionId(q);
    if (!sid || !fid) return;
    const fields = this.questionFields(q);
    const answer: Record<string, unknown> = {};
    for (const f of fields) {
      const key = this.qKey(fid, f.name);
      const picks = this.qSelections()[key] ?? [];
      const custom = (this.qTexts()[key] ?? '').trim();
      if (f.multiple) {
        answer[f.name] = custom ? [...picks, custom] : [...picks];
      } else {
        answer[f.name] = custom || picks[0] || '';
      }
    }
    await this.runAgentAction(
      fid,
      'Could not send answer',
      'Answer sent to agent',
      () =>
        this.api.client.POST('/api/agent/questions/{sid}/{fid}/reply', {
          params: { path: { sid, fid } },
          body: { answer, message: '' },
        }),
    );
  }

  async dismissQuestion(q: Record<string, unknown>): Promise<void> {
    const sid = String(q['sessionID'] ?? q['session_id'] ?? '');
    const fid = this.questionId(q);
    if (!sid || !fid) return;
    await this.runAgentAction(
      fid,
      'Could not dismiss question',
      'Question dismissed',
      () =>
        this.api.client.DELETE('/api/agent/questions/{sid}/{fid}', {
          params: { path: { sid, fid } },
        }),
      'info',
    );
  }
}

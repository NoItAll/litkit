import { Component, computed, input } from '@angular/core';
import {
  isPermissionToolError,
  isSubagentTool,
  toolDetailTitle,
} from '../core/chat-panel-helpers';
import type { ChatLiveTool } from '../core/workspace-state.service';
import { SafeMarkdownComponent } from './safe-markdown.component';

type ToolTraceEntry = Record<string, unknown> | ChatLiveTool;

/**
 * Unified collapsible tool-call trace for both persisted chat messages and live streaming turns.
 */
@Component({
  selector: 'lk-chat-tool-trace',
  standalone: true,
  imports: [SafeMarkdownComponent],
  template: `
    @if (tools().length > 0) {
      @let permCount = permissionErrorCount();
      @let waitCount = waitingCount();
      @let otherFailCount = otherErrorCount();
      <details
        class="tool-trace"
        [class.has-perm-error]="permCount > 0"
        [attr.open]="permCount > 0 || (live() && waitCount > 0) ? '' : null"
      >
        <summary>
          Tool calls ({{ tools().length }})
          @if (permCount > 0) {
            <span class="tool-perm-summary">{{ permCount }} permission {{ permCount === 1 ? 'error' : 'errors' }}</span>
          }
          @if (live() && waitCount > 0) {
            <span class="tool-wait-summary">Waiting for permission</span>
          }
          @if (otherFailCount > 0) {
            <span class="tool-err-summary">· {{ otherFailCount }} failed</span>
          }
        </summary>
        <ul class="tool-list mono">
          @for (t of tools(); track toolTrackKey(t, $index)) {
            @let isPermErr = isPermissionToolError(t);
            @let detail = toolDetailTitle(t, isPermErr);
            @let status = toolStatus(t);
            <li [class.tool-item-perm]="isPermErr" [class.tool-item-err]="!isPermErr && status === 'error'">
              <span class="tool-name">{{ toolName(t) }}</span>
              @if (isSubagentTool(t)) {
                <span class="tool-subagent-tag">subagent</span>
              }
              @if (isPermErr) {
                <span class="tool-perm-tag">(permission denied)</span>
              } @else if (status === 'error') {
                <span class="tool-err-tag">(failed)</span>
              } @else if (live() && status === 'waiting') {
                <span class="tool-wait-tag">(waiting for permission)</span>
              } @else if (live() || (status && status !== 'completed')) {
                <span class="tool-status-tag muted">({{ status }})</span>
              }
              @if (detail) {
                @if (isPermErr) {
                  <span class="tool-perm-detail"> · {{ detail }}</span>
                } @else if (status === 'error') {
                  <span class="tool-err-detail"> · {{ detail }}</span>
                } @else {
                  <span class="muted"> · {{ detail }}</span>
                }
              }
              @if (toolBrief(t); as brief) {
                <details class="brief-preview">
                  <summary>View extracted brief</summary>
                  <div class="brief-preview-body prose">
                    <lk-safe-markdown [markdown]="brief" />
                  </div>
                </details>
              }
            </li>
          }
        </ul>
      </details>
    }
  `,
  styles: [`
    .tool-trace {
      font-family: var(--font-ui);
      font-size: 0.8rem;
      margin-bottom: 0.5rem;
      padding: 0.3rem 0.6rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface-2);
    }
    .tool-trace summary {
      cursor: pointer;
      color: var(--muted);
      font-weight: 550;
      user-select: none;
    }
    .tool-trace.has-perm-error {
      border-color: var(--danger);
      background: var(--danger-bg);
    }
    .tool-trace.has-perm-error > summary {
      color: var(--danger-fg);
    }
    .tool-perm-summary {
      margin-left: 0.35rem;
      padding: 0.04rem 0.42rem;
      border-radius: 999px;
      background: var(--danger);
      color: var(--surface);
      font-size: 0.72rem;
      font-weight: 650;
    }
    .tool-wait-summary {
      margin-left: 0.35rem;
      padding: 0.04rem 0.42rem;
      border-radius: 999px;
      background: var(--warn-bg);
      color: var(--warn-fg);
      border: 1px solid var(--warn-fg);
      font-size: 0.72rem;
      font-weight: 650;
    }
    .tool-err-summary {
      margin-left: 0.35rem;
      color: var(--danger-fg);
      font-weight: 600;
    }
    .tool-list {
      list-style: none;
      margin: 0.35rem 0 0.1rem;
      padding-left: 0;
      font-size: 0.76rem;
      display: flex;
      flex-direction: column;
      gap: 0.18rem;
    }
    .tool-list > li {
      padding: 0.12rem 0.35rem;
      border-radius: var(--radius-sm);
    }
    .tool-name { font-weight: 600; color: var(--text); }
    .tool-subagent-tag {
      display: inline-block;
      margin-left: 0.3rem;
      padding: 0.02rem 0.36rem;
      border-radius: 999px;
      background: var(--ai-bg);
      color: var(--ai-fg);
      font-family: var(--font-ui);
      font-size: 0.66rem;
      font-weight: 650;
      vertical-align: baseline;
    }
    .tool-item-perm {
      padding: 0.2rem 0.4rem;
      border-radius: var(--radius-sm);
      background: var(--surface);
      border-left: 3px solid var(--danger);
    }
    .tool-item-err {
      padding: 0.18rem 0.4rem;
      border-radius: var(--radius-sm);
      background: var(--surface);
      border-left: 3px solid var(--warn-fg, #b45309);
    }
    .tool-perm-tag {
      display: inline-block;
      margin-left: 0.3rem;
      padding: 0.02rem 0.38rem;
      border-radius: 999px;
      background: var(--danger-bg);
      color: var(--danger-fg);
      border: 1px solid var(--danger);
      font-size: 0.7rem;
      font-weight: 650;
    }
    .tool-perm-detail {
      color: var(--danger-fg);
      font-weight: 500;
      word-break: break-word;
    }
    .tool-err-tag { margin-left: 0.3rem; color: var(--danger-fg); font-weight: 600; }
    .tool-err-detail { color: var(--danger-fg); word-break: break-word; }
    .tool-status-tag { margin-left: 0.3rem; }
    .tool-wait-tag {
      display: inline-block;
      margin-left: 0.3rem;
      padding: 0.02rem 0.38rem;
      border-radius: 999px;
      background: var(--warn-bg);
      color: var(--warn-fg);
      font-size: 0.7rem;
      font-weight: 600;
    }
    .brief-preview { margin-top: 0.25rem; font-family: inherit; }
    .brief-preview > summary { cursor: pointer; font-size: 0.74rem; color: var(--accent); }
    .brief-preview-body {
      margin-top: 0.3rem;
      padding: 0.45rem 0.6rem;
      border-radius: var(--radius-sm);
      background: var(--surface-2);
      border: 1px solid var(--border);
      max-height: 240px;
      overflow-y: auto;
      font-size: 0.78rem;
    }
  `],
})
export class ChatToolTraceComponent {
  readonly tools = input<ReadonlyArray<ToolTraceEntry>>([]);
  readonly live = input<boolean>(false);

  readonly isPermissionToolError = isPermissionToolError;
  readonly isSubagentTool = isSubagentTool;
  readonly toolDetailTitle = toolDetailTitle;

  readonly permissionErrorCount = computed(
    () => this.tools().filter((t) => isPermissionToolError(t)).length,
  );

  readonly failedCount = computed(
    () => this.tools().filter((t) => this.toolStatus(t) === 'error').length,
  );

  readonly otherErrorCount = computed(() =>
    Math.max(0, this.failedCount() - this.permissionErrorCount()),
  );

  readonly waitingCount = computed(
    () => this.tools().filter((t) => this.toolStatus(t) === 'waiting').length,
  );

  toolTrackKey(t: ToolTraceEntry, idx: number): string | number {
    if (this.live() && 'part' in t && typeof t.part === 'string' && t.part) {
      return t.part;
    }
    return idx;
  }

  toolName(t: ToolTraceEntry): string {
    return String((t as Record<string, unknown>)['tool'] ?? '');
  }

  toolStatus(t: ToolTraceEntry): string {
    return String((t as Record<string, unknown>)['status'] ?? '');
  }

  toolBrief(t: ToolTraceEntry): string {
    const raw = (t as Record<string, unknown>)['brief'];
    return raw ? String(raw) : '';
  }
}

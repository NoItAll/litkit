import { Component, input, output } from '@angular/core';
import { formatTokens } from '../core/chat-panel-helpers';

export interface ChatContextUsageView {
  tokens: number;
  limit: number | null;
  pct: number | null;
  input: number;
  output: number;
  cacheRead: number;
  estimated: boolean;
  rotated: boolean;
  carriedMessages: number;
  totalMessages: number;
  hasBrief: boolean;
  compactedAt: string;
}

@Component({
  selector: 'lk-chat-context-popover',
  standalone: true,
  template: `
    @let cu = usage();
    <div class="context-popover" role="dialog" aria-label="Chat context size" (click)="$event.stopPropagation()">
      <div class="opt-head">
        <span class="opt-title">Context size</span>
        <button type="button" class="ghost sm" (click)="close.emit()" aria-label="Close">×</button>
      </div>
      <div class="ctx-stats">
        <div class="ctx-row">
          <span class="muted">Current occupancy</span>
          <span class="mono">{{ cu.estimated && cu.tokens > 0 ? '~' : '' }}{{ formatTokens(cu.tokens) }}@if (cu.limit) { / {{ formatTokens(cu.limit) }} ({{ cu.pct }}%)}</span>
        </div>
        @if (cu.limit) {
          <meter class="ctx-meter" [value]="cu.tokens" [max]="cu.limit" [low]="cu.limit * 0.75" [high]="cu.limit * 0.9" [optimum]="0"></meter>
        }
        @if (!cu.estimated && (cu.input > 0 || cu.output > 0)) {
          <div class="ctx-row muted">
            <span>Prompt (cached) / output</span>
            <span class="mono">{{ formatTokens(cu.input) }} ({{ formatTokens(cu.cacheRead) }}) / {{ formatTokens(cu.output) }}</span>
          </div>
        }
        <div class="ctx-row muted">
          <span>Source</span>
          <span>{{ sourceLabel() }}</span>
        </div>
        @if (cu.hasBrief) {
          <div class="ctx-row muted">
            <span>Full-source brief</span>
            <span>Preserved across turns</span>
          </div>
        }
        @if (cu.compactedAt) {
          <div class="ctx-row muted">
            <span>Last compacted</span>
            <span>via OpenCode</span>
          </div>
        }
        @if (cu.rotated && cu.totalMessages > 0) {
          <div class="ctx-row muted">
            <span>Session carryover</span>
            <span>{{ cu.carriedMessages }} / {{ cu.totalMessages }} messages</span>
          </div>
        }
      </div>
      <div class="ctx-actions opt-divider">
        <button
          type="button"
          class="sm ctx-compact-btn"
          [disabled]="!canCompact()"
          (click)="compact.emit()"
          [title]="canCompact() ? 'Summarize older turns via OpenCode to free context space' : 'Send at least one message first to compact this chat session'"
        >
          {{ compacting() ? 'Compacting…' : 'Compact history' }}
        </button>
        <span class="muted ctx-compact-hint">Uses OpenCode compaction (or type <code class="mono">/compact</code>).</span>
      </div>
    </div>
  `,
  styles: [`
    .context-popover {
      position: absolute;
      right: 0.75rem;
      bottom: calc(100% + 4px);
      width: min(300px, calc(100% - 1.5rem));
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      box-shadow: var(--shadow-md);
      padding: 0.6rem 0.7rem;
      z-index: 45;
      display: flex;
      flex-direction: column;
      gap: 0.45rem;
    }
    .opt-head { display: flex; align-items: center; justify-content: space-between; gap: 0.35rem; }
    .opt-title { font-size: 0.8rem; font-weight: 640; color: var(--text); }
    .opt-divider { padding-top: 0.45rem; border-top: 1px solid var(--border); }
    .ctx-stats { display: flex; flex-direction: column; gap: 0.32rem; font-size: 0.76rem; }
    .ctx-row { display: flex; justify-content: space-between; align-items: baseline; gap: 0.5rem; }
    .ctx-meter { width: 100%; height: 8px; }
    .ctx-actions { display: flex; flex-direction: column; gap: 0.3rem; }
    .ctx-compact-btn { width: 100%; }
    .ctx-compact-hint { font-size: 0.71rem; line-height: 1.3; }
  `],
})
export class ChatContextPopoverComponent {
  readonly formatTokens = formatTokens;

  readonly usage = input.required<ChatContextUsageView>();
  readonly sourceLabel = input<string>('');
  readonly canCompact = input<boolean>(false);
  readonly compacting = input<boolean>(false);

  readonly close = output<void>();
  readonly compact = output<void>();
}

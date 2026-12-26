import { NgTemplateOutlet } from '@angular/common';
import { Component, computed, inject, input, signal } from '@angular/core';
import { CiteModalService } from '../core/cite-modal.service';
import { BlockNode, type InlineToken, figureTargets, parseMarkdown } from '../core/markdown-ast';
import { ToastService } from '../core/toast.service';
import { RecordFigureComponent } from './record-figure.component';
import { SafeMathComponent } from './safe-math.component';
import { SafeMermaidComponent } from './safe-mermaid.component';

@Component({
  selector: 'lk-safe-markdown',
  standalone: true,
  imports: [NgTemplateOutlet, RecordFigureComponent, SafeMathComponent, SafeMermaidComponent],
  template: `
    <ng-template #inlineTpl let-tokens="tokens">
      @for (t of tokens; track $index) {
        @switch (t.kind) {
          @case ('code') { <code class="inline-code mono">{{ t.text }}</code> }
          @case ('math_inline') { <lk-safe-math [tex]="t.tex" [display]="false" /> }
          @case ('bold') {
            <strong>
              @if (t.children) {
                <ng-container [ngTemplateOutlet]="inlineTpl" [ngTemplateOutletContext]="{ tokens: t.children }" />
              } @else {
                {{ t.text }}
              }
            </strong>
          }
          @case ('italic') {
            <em>
              @if (t.children) {
                <ng-container [ngTemplateOutlet]="inlineTpl" [ngTemplateOutletContext]="{ tokens: t.children }" />
              } @else {
                {{ t.text }}
              }
            </em>
          }
          @case ('strike') {
            <del>
              @if (t.children) {
                <ng-container [ngTemplateOutlet]="inlineTpl" [ngTemplateOutletContext]="{ tokens: t.children }" />
              } @else {
                {{ t.text }}
              }
            </del>
          }
          @case ('cite') {
            <button type="button" class="cite-chip" (click)="openCite(t.target)" [title]="'Inspect ' + t.target">{{ t.label }}</button>
          }
          @case ('external_link') {
            <span class="ext-link" [title]="t.url">
              <span class="ext-label">{{ t.label }}</span>
              <button type="button" class="ext-copy" (click)="copyText(t.url, 'URL copied')">Copy URL</button>
            </span>
          }
          @default { {{ t.text }} }
        }
      }
    </ng-template>

    <ng-template #blockListTpl let-blockList="blocks">
      @for (b of blockList; track $index) {
        @switch (b.kind) {
          @case ('heading') {
            <div class="md-h" [attr.data-level]="b.level">
              <ng-container [ngTemplateOutlet]="inlineTpl" [ngTemplateOutletContext]="{ tokens: b.tokens }" />
            </div>
          }
          @case ('table') {
            <div class="table-wrap md-table">
              <table>
                <thead>
                  <tr>
                    @for (cell of b.header; track $index) {
                      <th><ng-container [ngTemplateOutlet]="inlineTpl" [ngTemplateOutletContext]="{ tokens: cell }" /></th>
                    }
                  </tr>
                </thead>
                <tbody>
                  @for (row of b.rows; track $index) {
                    <tr>
                      @for (cell of row; track $index) {
                        <td><ng-container [ngTemplateOutlet]="inlineTpl" [ngTemplateOutletContext]="{ tokens: cell }" /></td>
                      }
                    </tr>
                  }
                </tbody>
              </table>
            </div>
          }
          @case ('callout') {
            <div class="callout" [attr.data-type]="b.calloutType">
              <div class="callout-title">{{ b.title }}</div>
              @if (b.tokens.length > 0) {
                <div class="callout-body">
                  <ng-container [ngTemplateOutlet]="inlineTpl" [ngTemplateOutletContext]="{ tokens: b.tokens }" />
                </div>
              }
            </div>
          }
          @case ('quote') {
            <blockquote>
              @if (b.blocks && b.blocks.length > 0) {
                <ng-container [ngTemplateOutlet]="blockListTpl" [ngTemplateOutletContext]="{ blocks: b.blocks }" />
              } @else {
                <ng-container [ngTemplateOutlet]="inlineTpl" [ngTemplateOutletContext]="{ tokens: b.tokens }" />
              }
            </blockquote>
          }
          @case ('math_block') {
            <lk-safe-math [tex]="b.tex" [display]="true" />
          }
          @case ('mermaid') {
            @if (drawings()) {
              <lk-safe-mermaid [source]="b.text" />
            } @else {
              <div class="code-block">
                <div class="code-head">
                  <span class="mono">mermaid</span>
                  <button type="button" class="ghost sm" (click)="copyCode($index, b.text)">
                    {{ copiedIdx() === $index ? 'Copied' : 'Copy' }}
                  </button>
                </div>
                <pre class="mono">{{ b.text }}</pre>
              </div>
            }
          }
          @case ('task_list') {
            <ul class="task-list">
              @for (item of b.items; track $index) {
                <li class="task-item" [class.done]="item.checked">
                  <input type="checkbox" [checked]="item.checked" disabled aria-label="Task item" />
                  <div class="task-body">
                    <span><ng-container [ngTemplateOutlet]="inlineTpl" [ngTemplateOutletContext]="{ tokens: item.tokens }" /></span>
                    @if (item.children && item.children.length > 0) {
                      <ng-container [ngTemplateOutlet]="blockListTpl" [ngTemplateOutletContext]="{ blocks: item.children }" />
                    }
                  </div>
                </li>
              }
            </ul>
          }
          @case ('code') {
            <div class="code-block">
              <div class="code-head">
                <span class="mono">{{ b.lang || 'text' }}</span>
                <button type="button" class="ghost sm" (click)="copyCode($index, b.text)">
                  {{ copiedIdx() === $index ? 'Copied' : 'Copy' }}
                </button>
              </div>
              <pre class="mono">{{ b.text }}</pre>
            </div>
          }
          @case ('ul') {
            <ul>
              @for (item of b.items; track $index) {
                <li>
                  <ng-container [ngTemplateOutlet]="inlineTpl" [ngTemplateOutletContext]="{ tokens: item.tokens }" />
                  @if (item.children.length > 0) {
                    <ng-container [ngTemplateOutlet]="blockListTpl" [ngTemplateOutletContext]="{ blocks: item.children }" />
                  }
                </li>
              }
            </ul>
          }
          @case ('ol') {
            <ol [attr.start]="b.start > 1 ? b.start : null">
              @for (item of b.items; track $index) {
                <li>
                  <ng-container [ngTemplateOutlet]="inlineTpl" [ngTemplateOutletContext]="{ tokens: item.tokens }" />
                  @if (item.children.length > 0) {
                    <ng-container [ngTemplateOutlet]="blockListTpl" [ngTemplateOutletContext]="{ blocks: item.children }" />
                  }
                </li>
              }
            </ol>
          }
          @case ('hr') {
            <hr class="md-hr" />
          }
          @default {
            @for (target of figures(b.tokens); track $index) {
              @defer { <lk-record-figure [target]="target" /> } @placeholder { <p class="muted">Loading…</p> }
            } @empty {
              <p>
                <ng-container [ngTemplateOutlet]="inlineTpl" [ngTemplateOutletContext]="{ tokens: b.tokens }" />
              </p>
            }
          }
        }
      }
    </ng-template>

    <div class="safe-md">
      <ng-container [ngTemplateOutlet]="blockListTpl" [ngTemplateOutletContext]="{ blocks: blocks() }" />
    </div>
  `,
  styles: [`
    .safe-md > :first-child { margin-top: 0; }
    .safe-md > :last-child { margin-bottom: 0; }
    .md-h { font-family: var(--font-ui); font-weight: 650; margin: 1rem 0 0.4rem; color: var(--text); }
    .md-h[data-level='1'] { font-size: 1.25rem; letter-spacing: -0.02em; }
    .md-h[data-level='2'] { font-size: 1.08rem; letter-spacing: -0.01em; }
    .md-h[data-level='3'] { font-size: 0.96rem; }
    .md-h[data-level='4'], .md-h[data-level='5'], .md-h[data-level='6'] { font-size: 0.88rem; color: var(--muted); }
    p { margin: 0 0 0.65rem; }
    ul, ol { margin: 0 0 0.7rem; padding-left: 1.35rem; }
    li { margin-bottom: 0.25rem; }
    li > ul, li > ol, .task-body > ul, .task-body > ol { margin: 0.25rem 0 0.2rem; }
    .task-list { list-style: none; padding-left: 0.2rem; }
    .task-item { display: flex; align-items: baseline; gap: 0.45rem; }
    .task-body { flex: 1 1 auto; min-width: 0; }
    .task-item.done { color: var(--muted); text-decoration: line-through; }
    blockquote {
      margin: 0.6rem 0;
      padding: 0.4rem 0.85rem;
      border-left: 3px solid var(--border-strong);
      color: var(--muted);
      background: var(--surface-2);
      border-radius: 0 var(--radius-sm) var(--radius-sm) 0;
    }
    blockquote > :first-child { margin-top: 0; }
    blockquote > :last-child { margin-bottom: 0; }
    .callout {
      margin: 0.7rem 0;
      padding: 0.55rem 0.85rem;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border);
      border-left: 3px solid var(--accent);
      background: var(--surface-2);
      font-family: var(--font-ui);
      font-size: 0.88rem;
    }
    .callout[data-type='gap'] { border-left-color: var(--stale-fg); background: var(--stale-bg); }
    .callout[data-type='warning'] { border-left-color: var(--warn-fg); background: var(--warn-bg); }
    .callout[data-type='inference'] { border-left-color: var(--accent); background: var(--accent-soft); }
    .callout-title { font-weight: 650; font-size: 0.82rem; margin-bottom: 0.2rem; }
    .callout-body { color: var(--text); }
    .code-block {
      margin: 0.65rem 0;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      overflow: hidden;
      background: var(--surface-2);
    }
    .code-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0.2rem 0.6rem;
      border-bottom: 1px solid var(--border);
      color: var(--muted);
      font-size: var(--text-xs, 0.79rem);
    }
    pre {
      margin: 0;
      padding: 0.65rem 0.75rem;
      overflow-x: auto;
      line-height: 1.45;
      background: transparent;
    }
    .inline-code {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 4px;
      padding: 0.04rem 0.32rem;
      font-size: 0.84em;
    }
    .md-table { margin: 0.7rem 0; font-family: var(--font-ui); font-size: 0.875rem; }
    .md-hr { border: 0; border-top: 1px solid var(--border); margin: 1rem 0; }
    .cite-chip {
      display: inline-flex;
      align-items: center;
      min-height: 0;
      padding: 0.05rem 0.42rem;
      margin: 0 0.08rem;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--accent-soft);
      color: var(--accent);
      font-family: var(--font-mono);
      font-size: 0.82em;
      font-weight: 550;
      line-height: 1.35;
      vertical-align: baseline;
    }
    .cite-chip:hover {
      background: var(--accent);
      color: var(--accent-ink);
      border-color: var(--accent);
    }
    .ext-link {
      display: inline-flex;
      align-items: center;
      gap: 0.28rem;
      padding: 0.04rem 0.35rem;
      border-radius: 4px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      font-family: var(--font-ui);
      font-size: 0.84em;
    }
    .ext-label { color: var(--text); word-break: break-word; }
    .ext-copy {
      min-height: 0;
      padding: 0.04rem 0.32rem;
      font-size: var(--text-xs, 0.79rem);
      border-radius: 3px;
      background: var(--surface);
      color: var(--muted);
    }
  `],
})
export class SafeMarkdownComponent {
  private readonly citeModal = inject(CiteModalService);
  private readonly toast = inject(ToastService);

  readonly markdown = input<string>('');
  /** Draw Mermaid diagrams, maps, comparisons and visualizations in place; notes do, chats show links. */
  readonly drawings = input<boolean>(false);
  readonly blocks = computed<BlockNode[]>(() => parseMarkdown(this.markdown()));
  readonly copiedIdx = signal<number | null>(null);

  figures(tokens: InlineToken[]): string[] {
    return this.drawings() ? figureTargets(tokens) : [];
  }

  openCite(target: string): void {
    this.citeModal.openTarget(target);
  }

  async copyCode(idx: number, text: string): Promise<void> {
    await this.copyText(text, 'Code copied');
    this.copiedIdx.set(idx);
    setTimeout(() => {
      if (this.copiedIdx() === idx) this.copiedIdx.set(null);
    }, 1400);
  }

  async copyText(text: string, msg: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      this.toast.show(msg, 'success');
    } catch {
      this.toast.show('Clipboard copy failed', 'error');
    }
  }
}

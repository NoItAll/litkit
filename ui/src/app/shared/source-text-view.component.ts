import { Component, input, output } from '@angular/core';

export interface SourceTextLineRow {
  lineNo: number;
  text: string;
  speaker: string;
  isTurnStart: boolean;
  pageNo: number | null;
  isPageStart: boolean;
}

export interface SourceTextCodePill {
  code_id: string;
  codebook_slug: string;
  path: string;
  owner: string;
  check_state: string;
}

@Component({
  selector: 'lk-source-text-view',
  standalone: true,
  template: `
    @if (contentError() && lines().length === 0) {
      <div class="empty">
        Could not load document text.
        <button type="button" class="link-btn" (click)="retryLoad.emit()">Retry</button>
      </div>
    } @else if (lines().length === 0) {
      <div class="empty">No extracted text available for this document yet.</div>
    } @else {
      <div class="text-doc prose" [class.has-speakers]="hasSpeakers()">
        @for (row of lines(); track row.lineNo) {
          @let pills = pillsForLine(row.lineNo);
          @let lineAnns = annotationsByLine().get(row.lineNo) ?? [];
          @if (row.isPageStart && row.pageNo) {
            <div class="text-page-sep mono muted" [attr.data-page-sep]="row.pageNo">{{ formatSeparator()(row.pageNo) }}</div>
          }
          <div
            [class]="'text-line' + (lineAnns.length > 0 ? ' line-hl-' + String(lineAnns[0]['color'] || 'yellow') : '')"
            [class.turn-start]="row.isTurnStart"
            [class.line-coded]="pills.length > 0"
            [class.line-hl-focused]="isLineAnnFocused(lineAnns)"
            [attr.data-line]="row.lineNo"
            [attr.data-page]="row.pageNo"
            [attr.data-speaker]="row.speaker"
            [class.search-line-active]="activeSearchLine() === row.lineNo || focusedLine() === row.lineNo"
          >
            <span class="line-no mono muted">{{ row.lineNo }}</span>
            @if (hasSpeakers()) {
              <span class="line-speaker">
                @if (row.isTurnStart && row.speaker) {
                  <span class="speaker-pill">{{ row.speaker }}</span>
                }
              </span>
            }
            <span class="line-body">{{ row.text || ' ' }}</span>
            @if (pills.length > 0 || lineAnns.length > 0) {
              <span class="line-codes" (mouseup)="$event.stopPropagation()">
                @for (a of lineAnns; track String(a['id'])) {
                  <button
                    type="button"
                    [class]="'hl-line-badge hl-badge-' + String(a['color'] || 'yellow') + (a['owner'] === 'agent' ? ' hl-badge-ai' : '')"
                    [title]="a['note'] ? String(a['note']) : (a['owner'] === 'agent' ? 'Open AI annotation note' : 'Open annotation note')"
                    (click)="focusAnnotation.emit({ ann: a, event: $event })"
                  >
                    {{ a['owner'] === 'agent' ? (a['note'] ? 'AI Note' : 'AI Annotation') : (a['note'] ? 'Note' : 'Annotation') }}
                  </button>
                }
                @for (p of pills; track p.code_id + $index) {
                  <button
                    type="button"
                    class="code-pill"
                    [class.code-pill-ai]="p.owner !== 'human'"
                    [title]="p.codebook_slug + ': ' + p.path"
                    (click)="codePillClick.emit(p)"
                  >
                    {{ p.path }}
                  </button>
                }
              </span>
            }
          </div>
        }
      </div>
    }
  `,
  styles: [`
    .text-doc {
      max-width: 840px;
      margin: 0 auto;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 1.25rem 1.4rem;
    }
    .text-line {
      display: grid;
      grid-template-columns: 40px minmax(0, 1fr) auto;
      gap: 0.65rem;
      padding: 0.1rem 0.25rem;
      align-items: start;
      border-radius: 3px;
    }
    .text-doc.has-speakers .text-line {
      grid-template-columns: 40px 104px minmax(0, 1fr) auto;
    }
    .text-line.turn-start { margin-top: 0.35rem; }
    .text-line.line-coded { background: color-mix(in srgb, var(--accent-soft) 55%, transparent); }
    .text-line.line-hl-yellow { background: var(--hl-yellow); }
    .text-line.line-hl-green { background: var(--hl-green); }
    .text-line.line-hl-red { background: var(--hl-red); }
    .text-line.line-hl-blue { background: var(--hl-blue); }
    .text-line.line-hl-focused { outline: 2px solid var(--accent); outline-offset: -1px; }
    .text-line.search-line-active { background: var(--accent-soft); border-radius: 3px; }
    .text-page-sep {
      font-size: 0.72rem;
      padding: 0.4rem 0.25rem 0.2rem;
      margin-top: 0.45rem;
      border-top: 1px dashed var(--border);
      user-select: none;
    }
    .text-page-sep:first-child { margin-top: 0; border-top: 0; }
    .hl-line-badge {
      font-size: 0.68rem;
      padding: 0.08rem 0.42rem;
      min-height: 0;
      border-radius: 999px;
      border: 1px solid var(--border-strong);
      background: var(--surface);
      color: var(--text);
      line-height: 1.3;
      cursor: pointer;
    }
    .hl-badge-yellow { border-color: #d4ad00; background: var(--hl-yellow); }
    .hl-badge-green { border-color: #2eb860; background: var(--hl-green); }
    .hl-badge-red { border-color: #dd4a4a; background: var(--hl-red); }
    .hl-badge-blue { border-color: #3d7fe0; background: var(--hl-blue); }
    .hl-badge-ai { border-style: dashed; }
    .line-no { text-align: right; user-select: none; font-size: 0.74rem; padding-top: 0.2rem; }
    .line-speaker { user-select: none; text-align: right; padding-top: 0.12rem; }
    .speaker-pill {
      display: inline-block;
      max-width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-size: 0.72rem;
      font-weight: 650;
      padding: 0.06rem 0.42rem;
      border-radius: 999px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      color: var(--text);
    }
    .line-body { white-space: pre-wrap; word-break: break-word; }
    .line-codes {
      user-select: none;
      display: flex;
      flex-wrap: wrap;
      justify-content: flex-end;
      gap: 4px;
      max-width: 240px;
    }
    .code-pill {
      font-size: 0.68rem;
      padding: 0.08rem 0.42rem;
      border-radius: 999px;
      border: 1px solid var(--accent);
      background: var(--accent-soft);
      color: var(--accent);
      line-height: 1.3;
      max-width: 220px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .code-pill.code-pill-ai {
      border-style: dashed;
      border-color: var(--warn-fg);
      background: var(--warn-bg);
      color: var(--warn-fg);
    }
  `],
})
export class SourceTextViewComponent {
  readonly String = String;

  readonly lines = input<SourceTextLineRow[]>([]);
  readonly hasSpeakers = input<boolean>(false);
  readonly contentError = input<string>('');
  readonly activeSearchLine = input<number | null>(null);
  readonly focusedLine = input<number | null>(null);
  readonly annotationsByLine = input<Map<number, Record<string, unknown>[]>>(new Map());
  readonly codedLines = input<Record<number, SourceTextCodePill[]>>({});
  readonly activeNoteAnnId = input<string>('');
  readonly highlightedAnnId = input<string>('');
  readonly formatSeparator = input.required<(pageNo: number) => string>();

  readonly retryLoad = output<void>();
  readonly focusAnnotation = output<{ ann: Record<string, unknown>; event: Event }>();
  readonly codePillClick = output<SourceTextCodePill>();

  pillsForLine(lineNo: number): SourceTextCodePill[] {
    return this.codedLines()[lineNo] ?? [];
  }

  isLineAnnFocused(anns: Record<string, unknown>[]): boolean {
    const active = this.activeNoteAnnId();
    const hl = this.highlightedAnnId();
    return anns.some((a) => {
      const id = String(a['id']);
      return id === active || id === hl;
    });
  }
}

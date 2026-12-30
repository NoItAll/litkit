import { Component, computed, input, output } from '@angular/core';

@Component({
  selector: 'lk-source-page-stage',
  standalone: true,
  template: `
    <div
      [class]="'page-stage' + (imageLoaded() ? ' img-loaded' : '')"
      [style.width.px]="stageWidthPx()"
      [style.aspect-ratio]="imageLoaded() ? null : aspectRatioCss()"
      [attr.data-page]="pageNum()"
    >
      @if (showPageChip()) {
        <span class="page-chip-badge mono">{{ pageBadge() }}</span>
      }
      @if (loaded()) {
        @if (imageFailed()) {
          <div class="page-placeholder page-error-box">
            <span>Page {{ pageNum() }} could not be drawn</span>
            <button type="button" class="sm" (click)="retryImage.emit()">Retry</button>
          </div>
        } @else {
          <img
            class="page-img"
            [src]="imageUrl()"
            draggable="false"
            [alt]="imageAlt()"
            (load)="imageLoad.emit()"
            (error)="imageError.emit()"
          />
        }
        <svg
          class="word-overlay"
          [class.armed-cursor]="armedCursor()"
          viewBox="0 0 1000 1000"
          preserveAspectRatio="none"
          (mousedown)="svgMouseDown.emit($event)"
          (mousemove)="svgMouseMove.emit($event)"
          (mouseup)="svgMouseUp.emit()"
          (dblclick)="svgDblClick.emit($event)"
        >
          @for (sr of searchRects(); track $index) {
            <rect
              class="search-match-rect"
              [attr.x]="sr[0] * 1000"
              [attr.y]="sr[1] * 1000"
              [attr.width]="Math.max(1, (sr[2] - sr[0]) * 1000)"
              [attr.height]="Math.max(1, (sr[3] - sr[1]) * 1000)"
            />
          }
          @for (a of annotations(); track String(a['id'])) {
            @for (r of annotationRects(a); track $index) {
              <rect
                [attr.class]="'hl-rect hl-' + String(a['color'] || 'yellow') + (a['owner'] === 'agent' ? ' hl-ai' : '') + ((activeNoteAnnId() === String(a['id']) || highlightedAnnId() === String(a['id'])) ? ' hl-focused' : '')"
                [attr.x]="r[0] * 1000"
                [attr.y]="r[1] * 1000"
                [attr.width]="Math.max(1, (r[2] - r[0]) * 1000)"
                [attr.height]="Math.max(1, (r[3] - r[1]) * 1000)"
                (mousedown)="$event.stopPropagation()"
                (click)="focusAnnotation.emit({ ann: a, event: $event })"
              />
            }
          }
          @for (r of selectedRects(); track $index) {
            <rect
              class="sel-rect"
              [attr.x]="r[0] * 1000"
              [attr.y]="r[1] * 1000"
              [attr.width]="Math.max(1, (r[2] - r[0]) * 1000)"
              [attr.height]="Math.max(1, (r[3] - r[1]) * 1000)"
            />
          }
        </svg>
      } @else {
        <div class="page-placeholder muted mono" [style.aspect-ratio]="aspectRatioCss()">Page {{ pageNum() }}…</div>
      }
    </div>
  `,
  styles: [`
    :host { display: inline-block; flex: 0 0 auto; }
    .page-stage {
      position: relative;
      display: inline-block;
      background: #ffffff;
      border: 1px solid var(--border);
      border-radius: 3px;
      box-shadow: var(--shadow-md);
      user-select: none;
    }
    .page-stage:not(.img-loaded) {
      aspect-ratio: 8.5 / 11;
    }
    .page-chip-badge {
      position: absolute;
      top: 6px;
      right: 8px;
      z-index: 3;
      font-size: 0.68rem;
      padding: 0.05rem 0.38rem;
      border-radius: 999px;
      background: rgba(20, 22, 28, 0.56);
      color: #ffffff;
      pointer-events: none;
    }
    .page-placeholder {
      width: 100%;
      aspect-ratio: 8.5 / 11;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 0.82rem;
      background: var(--surface);
    }
    .page-error-box {
      flex-direction: column;
      gap: 0.5rem;
      color: var(--danger-fg);
      position: relative;
      z-index: 4;
    }
    .page-img { display: block; width: 100%; height: auto; pointer-events: none; }
    .word-overlay { position: absolute; inset: 0; width: 100%; height: 100%; cursor: text; }
    .word-overlay.armed-cursor { cursor: crosshair; }
    .hl-rect { cursor: pointer; }
    .hl-rect.hl-ai { stroke: #6a42a3; stroke-width: 1.4; stroke-dasharray: 4 3; vector-effect: non-scaling-stroke; }
    .hl-rect.hl-focused { stroke: var(--accent); stroke-width: 2; stroke-dasharray: none; vector-effect: non-scaling-stroke; }
    .hl-yellow { fill: var(--hl-yellow); }
    .hl-green { fill: var(--hl-green); }
    .hl-red { fill: var(--hl-red); }
    .hl-blue { fill: var(--hl-blue); }
    .search-match-rect { fill: rgba(255, 149, 0, 0.36); stroke: rgba(217, 119, 6, 0.85); stroke-width: 1.4; pointer-events: none; }
    .sel-rect { fill: var(--sel-rect, rgba(140, 74, 39, 0.24)); pointer-events: none; }
  `],
})
export class SourcePageStageComponent {
  readonly String = String;
  readonly Math = Math;

  readonly pageNum = input.required<number>();
  readonly zoom = input<number>(100);
  readonly fitWidthPx = input<number | null>(null);
  readonly stageWidthPx = computed(() => {
    const fit = this.fitWidthPx();
    if (fit !== null && Number.isFinite(fit) && fit > 0) {
      return Math.max(200, Math.round(fit));
    }
    const z = Number(this.zoom());
    const clamped = Number.isFinite(z) ? Math.max(50, Math.min(300, Math.round(z))) : 100;
    return Math.round((720 * clamped) / 100);
  });
  readonly imageUrl = input<string>('');
  readonly imageAlt = input<string>('');
  readonly aspectRatioCss = input<string>('8.5 / 11');
  readonly loaded = input<boolean>(true);
  readonly imageLoaded = input<boolean>(false);
  readonly imageFailed = input<boolean>(false);
  readonly showPageChip = input<boolean>(false);
  readonly pageBadge = input<string>('');
  readonly armedCursor = input<boolean>(false);
  readonly searchRects = input<number[][]>([]);
  readonly annotations = input<Record<string, unknown>[]>([]);
  readonly activeNoteAnnId = input<string>('');
  readonly highlightedAnnId = input<string>('');
  readonly selectedRects = input<number[][]>([]);

  readonly imageLoad = output<void>();
  readonly imageError = output<void>();
  readonly retryImage = output<void>();
  readonly svgMouseDown = output<MouseEvent>();
  readonly svgMouseMove = output<MouseEvent>();
  readonly svgMouseUp = output<void>();
  readonly svgDblClick = output<MouseEvent>();
  readonly focusAnnotation = output<{ ann: Record<string, unknown>; event: Event }>();

  annotationRects(ann: Record<string, unknown>): number[][] {
    const raw = (ann['rects'] as number[][] | undefined) ?? [];
    return raw.filter((r) => Array.isArray(r) && r.length >= 4);
  }
}

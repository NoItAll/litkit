import {
  Component,
  DestroyRef,
  ElementRef,
  HostListener,
  afterRenderEffect,
  computed,
  inject,
  input,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { ApiService } from '../core/api.service';
import { ToastService } from '../core/toast.service';

export interface FloatingMenuRect {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export interface FloatingMenuPosition {
  top: number;
  left: number;
}

/** Position a fixed export menu below its trigger, flipping above or clamping inside the viewport as needed. */
export function computeExportMenuPosition(
  triggerRect: FloatingMenuRect,
  menuSize: { width: number; height: number },
  viewport: { width: number; height: number },
): FloatingMenuPosition {
  const gap = 4;
  const margin = 8;
  const spaceBelow = viewport.height - triggerRect.bottom - margin;
  const spaceAbove = triggerRect.top - margin;

  let top: number;
  if (spaceBelow >= menuSize.height + gap || spaceBelow >= spaceAbove) {
    top = Math.max(margin, Math.min(triggerRect.bottom + gap, Math.max(margin, viewport.height - menuSize.height - margin)));
  } else {
    top = Math.max(margin, triggerRect.top - menuSize.height - gap);
  }

  const maxLeft = Math.max(margin, viewport.width - menuSize.width - margin);
  const left = Math.max(margin, Math.min(maxLeft, triggerRect.right - menuSize.width));
  return { top: Math.round(top), left: Math.round(left) };
}

let activeExportMenu: ExportMenuComponent | null = null;

@Component({
  selector: 'lk-export-menu',
  standalone: true,
  template: `
    <div class="export-wrap">
      <button
        #triggerBtn
        type="button"
        class="export-trigger"
        [class.sm]="compact()"
        [class.ghost]="compact()"
        (click)="toggle($event)"
        [attr.aria-expanded]="open()"
      >
        Export ▾
      </button>
      @if (open()) {
        <div
          #menuEl
          class="export-menu"
          role="menu"
          [style.top.px]="menuPos().top"
          [style.left.px]="menuPos().left"
          (click)="$event.stopPropagation()"
        >
          <button type="button" class="menu-item" role="menuitem" (click)="copyMarkdown()">Copy Markdown</button>
          <a class="menu-item" role="menuitem" [href]="exportUrl('md')" [attr.download]="downloadName('md')" (click)="close()">
            Download .md
          </a>
          @if (showPdf()) {
            <a class="menu-item" role="menuitem" [href]="exportUrl('pdf')" [attr.download]="downloadName('pdf')" (click)="close()">
              Download .pdf
            </a>
          }
          @if (showCsv()) {
            <a class="menu-item" role="menuitem" [href]="exportUrl('csv')" [attr.download]="downloadName('csv')" (click)="close()">
              Download .csv
            </a>
          }
          @if (showSvg()) {
            <a class="menu-item" role="menuitem" [href]="exportUrl('svg')" [attr.download]="downloadName('svg')" (click)="close()">
              Download .svg
            </a>
          }
          @if (showZip()) {
            <a class="menu-item" role="menuitem" [href]="exportUrl('zip')" [attr.download]="downloadName('zip')" (click)="close()">
              Download .zip
            </a>
          }
        </div>
      }
    </div>
  `,
  styles: [`
    .export-wrap { position: relative; display: inline-block; }
    .export-menu {
      position: fixed;
      min-width: 158px;
      max-height: calc(100vh - 16px);
      overflow-y: auto;
      padding: 4px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      box-shadow: var(--shadow-md);
      z-index: 75;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .menu-item {
      display: flex;
      align-items: center;
      width: 100%;
      min-height: 30px;
      padding: 0.3rem 0.65rem;
      border: 0;
      border-radius: var(--radius-sm);
      background: transparent;
      color: var(--text);
      font-size: 0.84rem;
      font-weight: 450;
      text-align: left;
      justify-content: flex-start;
      text-decoration: none;
      cursor: pointer;
    }
    .menu-item:hover {
      background: var(--hover);
      color: var(--text);
      text-decoration: none;
    }
  `],
})
export class ExportMenuComponent {
  private readonly api = inject(ApiService);
  private readonly toast = inject(ToastService);
  private readonly el = inject(ElementRef<HTMLElement>);
  private readonly destroyRef = inject(DestroyRef);
  private readonly triggerBtn = viewChild<ElementRef<HTMLButtonElement>>('triggerBtn');
  private readonly menuEl = viewChild<ElementRef<HTMLElement>>('menuEl');

  readonly kind = input.required<string>();
  readonly entityId = input<string>('_');
  readonly compact = input<boolean>(false);
  readonly includeCsv = input<boolean>(false);
  readonly includeSvg = input<boolean>(false);
  readonly includeZip = input<boolean>(false);
  readonly includePdf = input<boolean>(false);

  readonly open = signal(false);
  readonly menuPos = signal<FloatingMenuPosition>({ top: 0, left: 0 });

  readonly showPdf = computed(() => this.includePdf());
  readonly showCsv = computed(() => this.includeCsv() || this.kind() === 'review');
  readonly showSvg = computed(() => this.includeSvg() || this.kind() === 'viz' || this.kind() === 'paper-map');
  readonly showZip = computed(() => this.includeZip() || this.kind() === 'viz');

  private listenersAttached = false;
  private readonly onViewportChange = (ev: Event): void => {
    if (!this.open()) return;
    const menu = this.menuEl()?.nativeElement;
    if (ev.type === 'scroll') {
      if (menu && ev.target instanceof Node && menu.contains(ev.target)) {
        return;
      }
      this.close();
      return;
    }
    this.repositionOrClose();
  };

  constructor() {
    afterRenderEffect(() => {
      if (!this.open()) return;
      const menu = this.menuEl()?.nativeElement;
      if (!menu) return;
      this.reposition(menu.getBoundingClientRect());
    });

    this.destroyRef.onDestroy(() => {
      this.detachViewportListeners();
      if (activeExportMenu === this) {
        activeExportMenu = null;
      }
    });
  }

  private estimatedMenuSize(): { width: number; height: number } {
    const items =
      2 +
      (this.showPdf() ? 1 : 0) +
      (this.showCsv() ? 1 : 0) +
      (this.showSvg() ? 1 : 0) +
      (this.showZip() ? 1 : 0);
    return { width: 168, height: items * 32 + 12 };
  }

  private reposition(measuredMenu?: { width: number; height: number }): void {
    if (typeof window === 'undefined') return;
    const btn = this.triggerBtn()?.nativeElement;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const size =
      measuredMenu && measuredMenu.width > 0 && measuredMenu.height > 0
        ? { width: measuredMenu.width, height: measuredMenu.height }
        : this.estimatedMenuSize();
    const next = computeExportMenuPosition(rect, size, {
      width: window.innerWidth,
      height: window.innerHeight,
    });
    const prev = untracked(() => this.menuPos());
    if (Math.abs(prev.top - next.top) > 1 || Math.abs(prev.left - next.left) > 1) {
      this.menuPos.set(next);
    }
  }

  private repositionOrClose(): void {
    if (typeof window === 'undefined') return;
    const btn = this.triggerBtn()?.nativeElement;
    if (!btn || !btn.isConnected) {
      this.close();
      return;
    }
    const rect = btn.getBoundingClientRect();
    if (rect.bottom < 0 || rect.top > window.innerHeight || rect.right < 0 || rect.left > window.innerWidth) {
      this.close();
      return;
    }
    const menu = this.menuEl()?.nativeElement;
    this.reposition(menu ? menu.getBoundingClientRect() : undefined);
  }

  private attachViewportListeners(): void {
    if (this.listenersAttached || typeof window === 'undefined') return;
    this.listenersAttached = true;
    window.addEventListener('scroll', this.onViewportChange, { capture: true, passive: true });
    window.addEventListener('resize', this.onViewportChange, { passive: true });
  }

  private detachViewportListeners(): void {
    if (!this.listenersAttached || typeof window === 'undefined') return;
    this.listenersAttached = false;
    window.removeEventListener('scroll', this.onViewportChange, { capture: true });
    window.removeEventListener('resize', this.onViewportChange);
  }

  toggle(ev: Event): void {
    ev.stopPropagation();
    if (this.open()) {
      this.close();
      return;
    }
    if (activeExportMenu && activeExportMenu !== this) {
      activeExportMenu.close();
    }
    activeExportMenu = this;
    this.reposition();
    this.open.set(true);
    this.attachViewportListeners();
  }

  close(): void {
    if (activeExportMenu === this) {
      activeExportMenu = null;
    }
    this.detachViewportListeners();
    if (this.open()) {
      this.open.set(false);
    }
  }

  @HostListener('document:click', ['$event'])
  onDocClick(ev: Event): void {
    if (this.open() && !this.el.nativeElement.contains(ev.target as Node)) {
      this.close();
    }
  }

  @HostListener('document:keydown.escape')
  onEsc(): void {
    if (this.open()) this.close();
  }

  exportUrl(fmt: 'md' | 'csv' | 'svg' | 'zip' | 'pdf'): string {
    const id = this.entityId() || '_';
    return `/api/export/${encodeURIComponent(this.kind())}/${encodeURIComponent(id)}?fmt=${fmt}`;
  }

  downloadName(fmt: string): string {
    const id = this.entityId() || '_';
    const base = id === '_' ? this.kind() : `${this.kind()}-${id}`;
    return `${base}.${fmt}`;
  }

  async copyMarkdown(): Promise<void> {
    this.close();
    try {
      const text = await this.api.fetchExportText(this.exportUrl('md'));
      await navigator.clipboard.writeText(text);
      this.toast.show('Markdown copied to clipboard', 'success');
    } catch (e) {
      this.toast.show(e instanceof Error ? e.message : 'Copy failed', 'error');
    }
  }
}

import { Component, CSP_NONCE, ElementRef, HostListener, OnDestroy, computed, effect, inject, input, signal, viewChild } from '@angular/core';
import { applySafeSvgCssom, getCspNonce, renderMermaidToSafeSvg, serializeCleanSvg } from '../core/mermaid-sanitizer';
import { ThemeService } from '../core/theme.service';
import { ToastService } from '../core/toast.service';

@Component({
  selector: 'lk-safe-mermaid',
  standalone: true,
  template: `
    <div class="mmd-card">
      <div class="mmd-head">
        <span class="mono muted">mermaid</span>
        <div class="row">
          @if (!error() && !loading()) {
            <button type="button" class="ghost sm" (click)="zoomOut()" title="Zoom out">−</button>
            <span class="mono muted zoom-lbl">{{ Math.round(scale() * 100) }}%</span>
            <button type="button" class="ghost sm" (click)="zoomIn()" title="Zoom in">+</button>
            <button type="button" class="ghost sm" (click)="resetZoom()" title="Reset zoom">100%</button>
            <button type="button" class="ghost sm" (click)="openFullscreen()" title="Expand diagram">Expand</button>
            <button type="button" class="ghost sm" (click)="downloadSvg()" title="Download SVG">SVG</button>
          }
          <button type="button" class="ghost sm" (click)="copySource()">
            {{ copied() ? 'Copied' : 'Copy' }}
          </button>
        </div>
      </div>

      @if (loading()) {
        <div class="mmd-status muted">Rendering Mermaid diagram…</div>
      } @else if (error()) {
        <div class="mmd-err">
          <div class="mmd-err-title">Mermaid syntax error</div>
          <pre class="mono mmd-err-msg">{{ error() }}</pre>
        </div>
      }

      <div class="mmd-viewport" [class.hidden]="loading() || !!error()">
        <div #canvas class="mmd-canvas"></div>
      </div>
    </div>

    @if (fullscreen()) {
      <div class="mmd-backdrop mmd-fullscreen" (click)="closeFullscreen()">
        <section class="mmd-modal" role="dialog" aria-modal="true" (click)="$event.stopPropagation()">
          <header class="mmd-head">
            <span class="mono muted">Mermaid Diagram</span>
            <div class="row">
              <button type="button" class="sm" (click)="downloadSvg()">Download .svg</button>
              <button type="button" class="ghost sm" (click)="closeFullscreen()" aria-label="Close">✕</button>
            </div>
          </header>
          <div class="mmd-modal-body">
            <div #modalCanvas class="mmd-modal-canvas"></div>
          </div>
        </section>
      </div>
    }
  `,
  styles: [`
    .mmd-card {
      margin: 0.7rem 0;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface);
      overflow: hidden;
    }
    .mmd-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;
      padding: 0.25rem 0.6rem;
      border-bottom: 1px solid var(--border);
      background: var(--surface-2);
      font-size: 0.76rem;
    }
    .zoom-lbl { font-size: 0.74rem; min-width: 36px; text-align: center; }
    .mmd-status { padding: 1rem; font-size: 0.84rem; text-align: center; }
    .mmd-viewport {
      padding: 0.85rem;
      overflow: auto;
      max-height: 480px;
      display: flex;
      align-items: flex-start;
      background: var(--surface);
    }
    .mmd-viewport.hidden { display: none; }
    .mmd-canvas {
      margin: 0 auto;
      flex: 0 0 auto;
      transform-origin: top left;
    }
    .mmd-err {
      padding: 0.75rem 0.9rem;
      background: var(--danger-bg);
      color: var(--danger-fg);
    }
    .mmd-err-title { font-weight: 600; font-size: 0.82rem; margin-bottom: 0.3rem; }
    .mmd-err-msg { margin: 0; white-space: pre-wrap; font-size: 0.78rem; }
    .mmd-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(16, 16, 20, 0.58);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 1.5rem;
      z-index: 96;
    }
    .mmd-modal {
      width: min(1100px, 96vw);
      max-height: 90vh;
      display: flex;
      flex-direction: column;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      box-shadow: var(--shadow-md);
      overflow: hidden;
    }
    .mmd-modal-body {
      flex: 1 1 auto;
      overflow: auto;
      padding: 1.25rem;
      display: flex;
      align-items: flex-start;
    }
    .mmd-modal-canvas {
      margin: 0 auto;
      flex: 0 0 auto;
    }
  `],
})
export class SafeMermaidComponent implements OnDestroy {
  private readonly theme = inject(ThemeService);
  private readonly toast = inject(ToastService);
  private readonly injectedNonce = inject(CSP_NONCE, { optional: true });
  readonly Math = Math;

  readonly source = input<string>('');
  readonly loading = signal(false);
  readonly error = signal<string | null>(null);
  readonly scale = signal(1);
  readonly copied = signal(false);
  readonly fullscreen = signal(false);

  private readonly canvasRef = viewChild<ElementRef<HTMLElement>>('canvas');
  private readonly modalCanvasRef = viewChild<ElementRef<HTMLElement>>('modalCanvas');
  private readonly lastSvg = signal<SVGSVGElement | null>(null);
  private readonly systemDark = signal<boolean>(
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)').matches
      : false,
  );
  private mql: MediaQueryList | null = null;
  private readonly onColorSchemeChange = (ev: MediaQueryListEvent): void => {
    this.systemDark.set(ev.matches);
  };
  private renderToken = 0;
  private modalCloneSeq = 0;

  private readonly effectiveTheme = computed<'dark' | 'light'>(() => {
    const mode = this.theme.mode();
    if (mode === 'dark') return 'dark';
    if (mode === 'light') return 'light';
    return this.systemDark() ? 'dark' : 'light';
  });

  constructor() {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      this.mql = window.matchMedia('(prefers-color-scheme: dark)');
      this.systemDark.set(this.mql.matches);
      if (typeof this.mql.addEventListener === 'function') {
        this.mql.addEventListener('change', this.onColorSchemeChange);
      }
    }

    effect(() => {
      const code = this.source();
      const th = this.effectiveTheme();
      void this.render(code, th);
    });

    effect(() => {
      const sc = this.scale();
      const el = this.canvasRef()?.nativeElement;
      if (el) {
        el.style.transform = sc === 1 ? '' : `scale(${sc})`;
      }
    });

    effect(() => {
      if (!this.fullscreen()) return;
      const host = this.modalCanvasRef()?.nativeElement;
      const svg = this.lastSvg();
      if (host && svg) {
        const { clone, pendingStyles } = this.cloneSvgWithUniqueIds(svg);
        host.replaceChildren(clone);
        for (const { el, cssText } of pendingStyles) {
          applySafeSvgCssom(el, cssText);
        }
      }
    });
  }

  ngOnDestroy(): void {
    if (this.mql && typeof this.mql.removeEventListener === 'function') {
      this.mql.removeEventListener('change', this.onColorSchemeChange);
    }
    this.mql = null;
  }

  @HostListener('document:keydown.escape', ['$event'])
  onEsc(ev: Event): void {
    if (this.fullscreen()) {
      ev.stopImmediatePropagation();
      this.closeFullscreen();
    }
  }

  private cloneSvgWithUniqueIds(svg: SVGSVGElement): {
    clone: SVGSVGElement;
    pendingStyles: Array<{ el: SVGElement; cssText: string }>;
  } {
    const clone = svg.cloneNode(true) as SVGSVGElement;
    const nonce = this.injectedNonce || getCspNonce();
    const prefix = `lk-mmd-fs-${++this.modalCloneSeq}-`;
    const idMap = new Map<string, string>();
    const elements: Element[] = [clone, ...Array.from(clone.querySelectorAll('*'))];
    for (const el of elements) {
      const oldId = el.getAttribute('id');
      if (oldId) {
        const newId = `${prefix}${oldId}`;
        idMap.set(oldId, newId);
        el.setAttribute('id', newId);
      }
    }

    const rewriteFragmentRefs = (val: string): string =>
      idMap.size === 0
        ? val
        : val.replace(/url\(\s*(['"]?)#([a-zA-Z0-9_.:-]+)\1\s*\)/g, (full, q: string, id: string) => {
            const mapped = idMap.get(id);
            return mapped ? `url(${q}#${mapped}${q})` : full;
          });

    const cssIdRe =
      idMap.size > 0
        ? new RegExp(
            `#(${Array.from(idMap.keys())
              .sort((a, b) => b.length - a.length)
              .map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
              .join('|')})(?![a-zA-Z0-9_-])`,
            'g',
          )
        : null;

    const pendingStyles: Array<{ el: SVGElement; cssText: string }> = [];

    for (const el of elements) {
      if (el.localName.toLowerCase() === 'style') {
        if (nonce) el.setAttribute('nonce', nonce);
        if (el.textContent && idMap.size > 0) {
          let css = rewriteFragmentRefs(el.textContent);
          if (cssIdRe) css = css.replace(cssIdRe, (_, id: string) => `#${idMap.get(id) ?? id}`);
          el.textContent = css;
        }
        continue;
      }

      const styleObj = (el as SVGElement).style;
      const decls: string[] = [];
      if (styleObj && styleObj.length > 0) {
        for (let i = 0; i < styleObj.length; i++) {
          const prop = styleObj[i];
          const val = styleObj.getPropertyValue(prop);
          if (val) decls.push(`${prop}: ${rewriteFragmentRefs(val)}`);
        }
      }
      const rawStyleAttr = el.getAttribute('style') ?? '';
      if (el.hasAttribute('style')) {
        el.removeAttribute('style');
      }
      const cssText = decls.length > 0 ? decls.join('; ') : rewriteFragmentRefs(rawStyleAttr);
      if (cssText.trim()) {
        pendingStyles.push({ el: el as SVGElement, cssText });
      }

      for (const attr of Array.from(el.attributes)) {
        if (attr.value.includes('url(')) {
          const nextVal = rewriteFragmentRefs(attr.value);
          if (nextVal !== attr.value) el.setAttribute(attr.name, nextVal);
        }
      }
    }
    return { clone, pendingStyles };
  }

  private async render(code: string, th: 'dark' | 'light'): Promise<void> {
    const seq = ++this.renderToken;
    this.loading.set(true);
    this.error.set(null);
    const nonce = this.injectedNonce || getCspNonce();
    const res = await renderMermaidToSafeSvg(code, th, document, nonce);
    if (seq !== this.renderToken) return;
    this.loading.set(false);
    this.error.set(res.error);
    this.lastSvg.set(res.svg);
    const host = this.canvasRef()?.nativeElement;
    if (host) {
      host.replaceChildren();
      if (res.svg) {
        host.appendChild(res.svg);
      }
    }
  }

  zoomIn(): void {
    this.scale.update((v) => Math.min(2.5, +(v + 0.2).toFixed(2)));
  }

  zoomOut(): void {
    this.scale.update((v) => Math.max(0.4, +(v - 0.2).toFixed(2)));
  }

  resetZoom(): void {
    this.scale.set(1);
  }

  openFullscreen(): void {
    if (!this.lastSvg()) return;
    this.fullscreen.set(true);
  }

  closeFullscreen(): void {
    this.fullscreen.set(false);
  }

  async copySource(): Promise<void> {
    try {
      await navigator.clipboard.writeText(this.source());
      this.copied.set(true);
      this.toast.show('Mermaid code copied', 'success');
      setTimeout(() => this.copied.set(false), 1400);
    } catch {
      this.toast.show('Copy failed', 'error');
    }
  }

  downloadSvg(): void {
    const svg = this.lastSvg();
    if (!svg) return;
    const xml = serializeCleanSvg(svg);
    const blob = new Blob([xml], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'diagram.svg';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

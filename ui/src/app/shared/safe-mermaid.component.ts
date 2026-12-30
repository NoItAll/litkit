import {
  Component,
  CSP_NONCE,
  ElementRef,
  OnDestroy,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { FocusTrapDirective } from '../core/focus-trap';
import { applySafeSvgCssom, downloadCleanSvg, getCspNonce, renderMermaidToSafeSvg } from '../core/mermaid-sanitizer';
import { ThemeService, isThemeDark } from '../core/theme.service';
import { ToastService } from '../core/toast.service';
import { lockBodyScroll } from '../core/ui-utils';

export const MODAL_MIN_SCALE = 0.25;
export const MODAL_MAX_SCALE = 4;
export const MODAL_FIT_PADDING = 32;
const MODAL_ZOOM_STEP = 0.25;
const MODAL_WHEEL_STEP = 0.2;

export interface SvgNaturalSize {
  width: number;
  height: number;
}

function parseNumericSvgLength(raw: string | null): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('%')) return null;
  const m = trimmed.match(/^([0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:px)?$/i);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function parseSvgNaturalSize(
  svg: Pick<SVGSVGElement, 'getAttribute'> | null | undefined,
): SvgNaturalSize | null {
  if (!svg || typeof svg.getAttribute !== 'function') return null;
  const rawVb = svg.getAttribute('viewBox') ?? svg.getAttribute('viewbox');
  if (rawVb) {
    const parts = rawVb.trim().split(/[\s,]+/);
    if (parts.length === 4) {
      const w = Number(parts[2]);
      const h = Number(parts[3]);
      if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
        return { width: w, height: h };
      }
    }
  }
  const w = parseNumericSvgLength(svg.getAttribute('width'));
  const h = parseNumericSvgLength(svg.getAttribute('height'));
  if (w !== null && h !== null) {
    return { width: w, height: h };
  }
  return null;
}

export function computeFitScale(
  naturalW: number,
  naturalH: number,
  viewportW: number,
  viewportH: number,
  padding = MODAL_FIT_PADDING,
  minScale = MODAL_MIN_SCALE,
  maxScale = MODAL_MAX_SCALE,
): number {
  if (
    !Number.isFinite(naturalW) ||
    !Number.isFinite(naturalH) ||
    !Number.isFinite(viewportW) ||
    !Number.isFinite(viewportH) ||
    naturalW <= 0 ||
    naturalH <= 0 ||
    viewportW <= 0 ||
    viewportH <= 0
  ) {
    return 1;
  }
  const pad = Math.max(0, padding);
  const availW = Math.max(1, viewportW - pad * 2);
  const availH = Math.max(1, viewportH - pad * 2);
  const raw = Math.min(availW / naturalW, availH / naturalH);
  return Math.min(maxScale, Math.max(minScale, raw));
}

function clampModalScale(scale: number): number {
  if (!Number.isFinite(scale)) return 1;
  return Math.min(MODAL_MAX_SCALE, Math.max(MODAL_MIN_SCALE, Number(scale.toFixed(2))));
}

function stripStylePropFromRawCss(rawCss: string, propToStrip: string): string {
  const target = propToStrip.toLowerCase();
  return rawCss
    .split(';')
    .map((part) => part.trim())
    .filter((part) => {
      if (!part) return false;
      const idx = part.indexOf(':');
      if (idx <= 0) return false;
      return part.slice(0, idx).trim().toLowerCase() !== target;
    })
    .join('; ');
}

export function cloneSvgWithUniqueIds(
  svg: SVGSVGElement,
  prefix: string,
  nonce = '',
): {
  clone: SVGSVGElement;
  pendingStyles: Array<{ el: SVGElement; cssText: string }>;
} {
  const clone = svg.cloneNode(true) as SVGSVGElement;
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

    const isRoot = el === clone;
    const styleObj = (el as SVGElement).style;
    if (isRoot && styleObj && typeof styleObj.removeProperty === 'function') {
      styleObj.removeProperty('max-width');
    }
    const decls: string[] = [];
    if (styleObj && styleObj.length > 0) {
      for (let i = 0; i < styleObj.length; i++) {
        const prop = styleObj[i];
        if (isRoot && prop.toLowerCase() === 'max-width') continue;
        const val = styleObj.getPropertyValue(prop);
        if (val) decls.push(`${prop}: ${rewriteFragmentRefs(val)}`);
      }
    }
    const rawStyleAttr = el.getAttribute('style') ?? '';
    if (el.hasAttribute('style')) {
      el.removeAttribute('style');
    }
    const filteredRaw = isRoot ? stripStylePropFromRawCss(rawStyleAttr, 'max-width') : rawStyleAttr;
    const cssText = decls.length > 0 ? decls.join('; ') : rewriteFragmentRefs(filteredRaw);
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

@Component({
  selector: 'lk-safe-mermaid',
  standalone: true,
  imports: [FocusTrapDirective],
  host: {
    '(window:resize)': 'onWindowResize()',
    '(window:keydown)': 'onWindowKeydown($event)',
  },
  template: `
    <div class="mmd-card">
      <div class="mmd-head">
        <span class="mono muted mmd-title">mermaid</span>
        <div class="mmd-actions">
          @if (!error() && !loading()) {
            <button type="button" class="ghost sm" (click)="zoomOut()" title="Zoom out" aria-label="Zoom out">−</button>
            <span class="mono muted zoom-lbl">{{ Math.round(scale() * 100) }}%</span>
            <button type="button" class="ghost sm" (click)="zoomIn()" title="Zoom in" aria-label="Zoom in">+</button>
            <button type="button" class="ghost sm" (click)="resetZoom()" title="Reset zoom">100%</button>
            <button
              type="button"
              class="ghost sm"
              (click)="openFullscreen()"
              title="Open full screen"
              aria-label="Open Mermaid diagram in full screen"
            >Full screen</button>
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

      <div class="mmd-viewport" [class.hidden]="loading() || !!error()" (dblclick)="openFullscreen()">
        <div #canvas class="mmd-canvas" title="Double-click to open full screen"></div>
      </div>
    </div>

    @if (fullscreen()) {
      <div class="mmd-backdrop mmd-fullscreen" (click)="closeFullscreen()">
        <section
          class="mmd-modal"
          role="dialog"
          aria-modal="true"
          aria-label="Mermaid diagram"
          lkFocusTrap
          [trapEscape]="true"
          (escapeClose)="closeFullscreen()"
          (click)="$event.stopPropagation()"
        >
          <header class="mmd-head mmd-modal-head">
            <span class="mono muted mmd-title">Mermaid Diagram</span>
            <div class="mmd-actions">
              <button
                type="button"
                class="ghost sm"
                (click)="modalZoomOut()"
                [disabled]="effectiveModalScale() <= minModalScale"
                title="Zoom out (-)"
                aria-label="Zoom out"
              >−</button>
              <span class="mono muted zoom-lbl">{{ Math.round(effectiveModalScale() * 100) }}%</span>
              <button
                type="button"
                class="ghost sm"
                (click)="modalZoomIn()"
                [disabled]="effectiveModalScale() >= maxModalScale"
                title="Zoom in (+)"
                aria-label="Zoom in"
              >+</button>
              <button
                type="button"
                class="ghost sm"
                [class.active]="!modalFit() && Math.round(effectiveModalScale() * 100) === 100"
                (click)="modalResetZoom()"
                title="Actual size (0)"
              >100%</button>
              <button
                type="button"
                class="ghost sm"
                [class.active]="modalFit()"
                [attr.aria-pressed]="modalFit()"
                (click)="modalFitToScreen()"
                title="Fit to screen (F)"
              >Fit</button>
              <button type="button" class="ghost sm" (click)="copySource()">
                {{ copied() ? 'Copied' : 'Copy' }}
              </button>
              <button type="button" class="sm" (click)="downloadSvg()">Download .svg</button>
              <button
                type="button"
                class="ghost sm"
                (click)="closeFullscreen()"
                title="Exit full screen (Esc)"
                aria-label="Exit full screen"
              >✕</button>
            </div>
          </header>
          <div
            #modalBody
            class="mmd-modal-body"
            [class.can-pan]="modalCanPan()"
            [class.panning]="modalPanning()"
            (wheel)="onModalWheel($event)"
            (pointerdown)="onModalPointerDown($event)"
            (pointermove)="onModalPointerMove($event)"
            (pointerup)="onModalPointerEnd($event)"
            (pointercancel)="onModalPointerEnd($event)"
            (lostpointercapture)="onModalPointerEnd($event)"
          >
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
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 0.25rem 0.45rem;
      padding: 0.28rem 0.55rem;
      border-bottom: 1px solid var(--border);
      background: var(--surface-2);
      font-size: 0.76rem;
    }
    .mmd-title {
      flex: 0 0 auto;
    }
    .mmd-actions {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.2rem;
      min-width: 0;
    }
    .mmd-head button.sm {
      min-height: 24px;
      padding: 0.14rem 0.42rem;
      font-size: 0.76rem;
    }
    .mmd-actions button.active {
      background: var(--accent-soft);
      color: var(--accent);
      border-color: var(--accent);
    }
    .mmd-actions button.active:hover:not(:disabled) {
      background: var(--accent-soft);
      color: var(--accent);
      border-color: var(--accent);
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
      cursor: zoom-in;
    }
    .mmd-err {
      padding: 0.75rem 0.9rem;
      background: var(--danger-bg);
      color: var(--danger-fg);
    }
    .mmd-err-title { font-weight: 600; font-size: 0.82rem; margin-bottom: 0.3rem; }
    .mmd-err-msg { margin: 0; white-space: pre-wrap; font-size: 0.78rem; }
    .mmd-backdrop.mmd-fullscreen {
      position: fixed;
      inset: 0;
      padding: 0;
      background: var(--surface);
      display: flex;
      align-items: stretch;
      justify-content: stretch;
      z-index: 110;
    }
    .mmd-modal {
      width: 100vw;
      height: 100vh;
      max-width: none;
      max-height: none;
      display: flex;
      flex-direction: column;
      background: var(--surface);
      border: 0;
      border-radius: 0;
      overflow: hidden;
    }
    .mmd-modal-head {
      flex: 0 0 auto;
      padding: 0.45rem 0.85rem;
    }
    .mmd-modal-body {
      flex: 1 1 auto;
      overflow: auto;
      padding: 1.5rem;
      display: flex;
      background: var(--surface);
    }
    .mmd-modal-body.can-pan {
      cursor: grab;
      user-select: none;
    }
    .mmd-modal-body.panning {
      cursor: grabbing;
      user-select: none;
    }
    .mmd-modal-canvas {
      margin: auto;
      flex: 0 0 auto;
    }
  `],
})
export class SafeMermaidComponent implements OnDestroy {
  private readonly theme = inject(ThemeService);
  private readonly toast = inject(ToastService);
  private readonly injectedNonce = inject(CSP_NONCE, { optional: true });
  readonly Math = Math;
  readonly minModalScale = MODAL_MIN_SCALE;
  readonly maxModalScale = MODAL_MAX_SCALE;

  readonly source = input<string>('');
  readonly loading = signal(false);
  readonly error = signal<string | null>(null);
  readonly scale = signal(1);
  readonly copied = signal(false);
  readonly fullscreen = signal(false);
  readonly modalFit = signal(true);
  readonly modalScale = signal(1);
  readonly modalFitScale = signal(1);
  readonly modalCanPan = signal(false);
  readonly modalPanning = signal(false);
  readonly effectiveModalScale = computed(() =>
    this.modalFit() ? this.modalFitScale() : this.modalScale(),
  );

  private readonly canvasRef = viewChild<ElementRef<HTMLElement>>('canvas');
  private readonly modalBodyRef = viewChild<ElementRef<HTMLElement>>('modalBody');
  private readonly modalCanvasRef = viewChild<ElementRef<HTMLElement>>('modalCanvas');
  readonly lastSvg = signal<SVGSVGElement | null>(null);
  private readonly modalNaturalSize = signal<SvgNaturalSize | null>(null);
  private modalSvgEl: SVGSVGElement | null = null;
  private unlockBodyScroll: (() => void) | null = null;
  private dragState: {
    pointerId: number;
    startX: number;
    startY: number;
    startScrollLeft: number;
    startScrollTop: number;
  } | null = null;
  private renderToken = 0;
  private modalCloneSeq = 0;

  private readonly effectiveTheme = computed<'dark' | 'light'>(() => (isThemeDark(this.theme) ? 'dark' : 'light'));

  constructor() {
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
      if (!this.fullscreen()) {
        this.modalSvgEl = null;
        return;
      }
      const host = this.modalCanvasRef()?.nativeElement;
      const svg = this.lastSvg();
      if (!host) return;
      untracked(() => {
        if (!svg) {
          host.replaceChildren();
          this.modalSvgEl = null;
          this.modalNaturalSize.set(null);
          this.modalCanPan.set(false);
          return;
        }
        const nonce = this.injectedNonce || getCspNonce();
        const prefix = `lk-mmd-fs-${++this.modalCloneSeq}-`;
        const { clone, pendingStyles } = cloneSvgWithUniqueIds(svg, prefix, nonce);
        let natural = this.resolveNaturalSize(svg, this.scale());
        this.modalSvgEl = clone;
        host.replaceChildren(clone);
        for (const { el, cssText } of pendingStyles) {
          applySafeSvgCssom(el, cssText);
        }
        if (!natural) {
          natural = this.resolveNaturalSize(clone, 1);
        }
        this.modalNaturalSize.set(natural);
        this.recomputeModalFitScale();
        this.applyModalSvgScale(clone, natural, this.effectiveModalScale());
        this.updateModalCanPan();
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => {
            if (!this.fullscreen() || this.modalSvgEl !== clone) return;
            if (!this.modalNaturalSize()) {
              const measured = this.resolveNaturalSize(clone, 1);
              if (measured) this.modalNaturalSize.set(measured);
            }
            if (this.modalFit()) {
              this.recomputeModalFitScale();
            }
            this.applyModalSvgScale(clone, this.modalNaturalSize(), this.effectiveModalScale());
            this.updateModalCanPan();
          });
        }
      });
    });

    effect(() => {
      if (!this.fullscreen()) return;
      const sc = this.effectiveModalScale();
      const natural = this.modalNaturalSize();
      if (this.modalSvgEl) {
        this.applyModalSvgScale(this.modalSvgEl, natural, sc);
        this.updateModalCanPan();
      }
    });
  }

  private copyTimer: ReturnType<typeof setTimeout> | null = null;

  ngOnDestroy(): void {
    ++this.renderToken;
    if (this.copyTimer) {
      clearTimeout(this.copyTimer);
      this.copyTimer = null;
    }
    this.restoreBodyOverflow();
    this.dragState = null;
    this.modalSvgEl = null;
  }

  private resolveNaturalSize(svg: SVGSVGElement, inlineScale = 1): SvgNaturalSize | null {
    const parsed = parseSvgNaturalSize(svg);
    if (parsed) return parsed;
    if (typeof svg.getBoundingClientRect === 'function') {
      const rect = svg.getBoundingClientRect();
      const div = inlineScale > 0 && Number.isFinite(inlineScale) ? inlineScale : 1;
      const w = rect ? rect.width / div : 0;
      const h = rect ? rect.height / div : 0;
      if (w > 0 && h > 0) {
        return { width: w, height: h };
      }
    }
    return null;
  }

  private applyModalSvgScale(svg: SVGSVGElement, natural: SvgNaturalSize | null, scale: number): void {
    if (!natural) {
      if (svg.style) {
        svg.style.transformOrigin = 'top left';
        svg.style.transform = scale === 1 ? '' : `scale(${scale})`;
      }
      return;
    }
    if (!svg.getAttribute('viewBox') && !svg.getAttribute('viewbox')) {
      svg.setAttribute('viewBox', `0 0 ${natural.width} ${natural.height}`);
    }
    const pxW = Math.max(1, Math.round(natural.width * scale));
    const pxH = Math.max(1, Math.round(natural.height * scale));
    svg.setAttribute('width', String(pxW));
    svg.setAttribute('height', String(pxH));
    if (svg.style) {
      svg.style.transform = '';
      svg.style.width = `${pxW}px`;
      svg.style.height = `${pxH}px`;
      svg.style.display = 'block';
    }
  }

  private updateModalCanPan(): void {
    const body = this.modalBodyRef()?.nativeElement;
    if (!body) {
      this.modalCanPan.set(false);
      return;
    }
    const overflows =
      body.scrollWidth > body.clientWidth + 1 || body.scrollHeight > body.clientHeight + 1;
    this.modalCanPan.set(overflows);
  }

  recomputeModalFitScale(): void {
    const svg = this.lastSvg();
    const natural = this.modalNaturalSize() ?? (svg ? this.resolveNaturalSize(svg, this.scale()) : null);
    if (!natural) {
      this.modalFitScale.set(1);
      return;
    }
    const body = this.modalBodyRef()?.nativeElement;
    let vpW = body && body.clientWidth > 0 ? body.clientWidth : 0;
    let vpH = body && body.clientHeight > 0 ? body.clientHeight : 0;
    if ((vpW <= 0 || vpH <= 0) && typeof window !== 'undefined') {
      vpW = window.innerWidth || 0;
      vpH = Math.max(0, (window.innerHeight || 0) - 48);
    }
    if (vpW <= 0 || vpH <= 0) {
      this.modalFitScale.set(1);
      return;
    }
    this.modalFitScale.set(computeFitScale(natural.width, natural.height, vpW, vpH));
  }

  private restoreBodyOverflow(): void {
    if (this.unlockBodyScroll) {
      const fn = this.unlockBodyScroll;
      this.unlockBodyScroll = null;
      fn();
    }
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
    const svg = this.lastSvg();
    if (!svg) return;
    if (this.fullscreen()) return;
    this.unlockBodyScroll = lockBodyScroll();
    this.modalNaturalSize.set(this.resolveNaturalSize(svg, this.scale()));
    this.modalFit.set(true);
    this.modalScale.set(1);
    this.modalPanning.set(false);
    this.recomputeModalFitScale();
    this.fullscreen.set(true);
  }

  closeFullscreen(): void {
    this.fullscreen.set(false);
    this.modalPanning.set(false);
    this.modalCanPan.set(false);
    this.dragState = null;
    this.modalSvgEl = null;
    this.restoreBodyOverflow();
  }

  modalZoomIn(step = MODAL_ZOOM_STEP): void {
    const next = clampModalScale(this.effectiveModalScale() + step);
    this.modalFit.set(false);
    this.modalScale.set(next);
  }

  modalZoomOut(step = MODAL_ZOOM_STEP): void {
    const next = clampModalScale(this.effectiveModalScale() - step);
    this.modalFit.set(false);
    this.modalScale.set(next);
  }

  modalResetZoom(): void {
    this.modalFit.set(false);
    this.modalScale.set(1);
  }

  modalFitToScreen(): void {
    this.modalFit.set(true);
    this.recomputeModalFitScale();
  }

  onWindowResize(): void {
    if (!this.fullscreen()) return;
    if (this.modalFit()) {
      this.recomputeModalFitScale();
    }
    this.updateModalCanPan();
  }

  onWindowKeydown(ev: KeyboardEvent): void {
    if (!this.fullscreen()) return;
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    const target = (ev.target ?? (typeof document !== 'undefined' ? document.activeElement : null)) as
      | (HTMLElement & { isContentEditable?: boolean })
      | null;
    if (target) {
      const tag = (target.tagName ?? '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || target.isContentEditable) {
        return;
      }
    }
    if (ev.key === '+' || ev.key === '=') {
      ev.preventDefault();
      this.modalZoomIn();
    } else if (ev.key === '-' || ev.key === '_') {
      ev.preventDefault();
      this.modalZoomOut();
    } else if (ev.key === '0') {
      ev.preventDefault();
      this.modalResetZoom();
    } else if (ev.key === 'f' || ev.key === 'F') {
      ev.preventDefault();
      this.modalFitToScreen();
    }
  }

  onModalWheel(ev: WheelEvent): void {
    if (!this.fullscreen()) return;
    if (!ev.ctrlKey && !ev.metaKey) return;
    ev.preventDefault();
    if (ev.deltaY < 0) {
      this.modalZoomIn(MODAL_WHEEL_STEP);
    } else if (ev.deltaY > 0) {
      this.modalZoomOut(MODAL_WHEEL_STEP);
    }
  }

  onModalPointerDown(ev: PointerEvent): void {
    if (ev.button !== 0) return;
    const body = this.modalBodyRef()?.nativeElement;
    if (!body) return;
    if (typeof body.getBoundingClientRect === 'function') {
      const rect = body.getBoundingClientRect();
      const innerLeft = rect.left + (body.clientLeft || 0);
      const innerTop = rect.top + (body.clientTop || 0);
      if (
        rect.width > 0 &&
        rect.height > 0 &&
        (ev.clientX < innerLeft ||
          ev.clientX >= innerLeft + body.clientWidth ||
          ev.clientY < innerTop ||
          ev.clientY >= innerTop + body.clientHeight)
      ) {
        return;
      }
    }
    const canPan = body.scrollWidth > body.clientWidth + 1 || body.scrollHeight > body.clientHeight + 1;
    this.modalCanPan.set(canPan);
    if (!canPan) return;
    this.dragState = {
      pointerId: ev.pointerId,
      startX: ev.clientX,
      startY: ev.clientY,
      startScrollLeft: body.scrollLeft,
      startScrollTop: body.scrollTop,
    };
    this.modalPanning.set(true);
    if (typeof body.setPointerCapture === 'function') {
      try {
        body.setPointerCapture(ev.pointerId);
      } catch {
        // Ignore synthetic pointer events without active pointer
      }
    }
    ev.preventDefault();
  }

  onModalPointerMove(ev: PointerEvent): void {
    if (!this.dragState || ev.pointerId !== this.dragState.pointerId) return;
    const body = this.modalBodyRef()?.nativeElement;
    if (!body) return;
    body.scrollLeft = this.dragState.startScrollLeft - (ev.clientX - this.dragState.startX);
    body.scrollTop = this.dragState.startScrollTop - (ev.clientY - this.dragState.startY);
  }

  onModalPointerEnd(ev: PointerEvent): void {
    if (!this.dragState || ev.pointerId !== this.dragState.pointerId) return;
    const body = this.modalBodyRef()?.nativeElement;
    if (body && typeof body.releasePointerCapture === 'function') {
      try {
        body.releasePointerCapture(ev.pointerId);
      } catch {
        // Ignore if pointer capture already released
      }
    }
    this.dragState = null;
    this.modalPanning.set(false);
  }

  async copySource(): Promise<void> {
    try {
      await navigator.clipboard.writeText(this.source());
      this.copied.set(true);
      this.toast.show('Mermaid code copied', 'success');
      if (this.copyTimer) clearTimeout(this.copyTimer);
      this.copyTimer = setTimeout(() => {
        this.copyTimer = null;
        this.copied.set(false);
      }, 1400);
    } catch {
      this.toast.show('Copy failed', 'error');
    }
  }

  downloadSvg(): void {
    const svg = this.lastSvg();
    if (!svg) return;
    downloadCleanSvg(svg, 'diagram.svg');
  }
}

/**
 * Offline hardened Mermaid renderer & strict SVG DOM sanitizer.
 * - Lazy-loads `mermaid` only when needed.
 * - Forces securityLevel: 'stricter' and imageLabels: false.
 * - Parses SVG with DOMParser and rebuilds via createElementNS allowlist (zero raw HTML injection).
 * - Attaches Angular CSP nonce to sanitized SVG <style> blocks and maps inline styles via CSSOM.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';

const ALLOWED_SVG_TAGS = new Set([
  'svg',
  'g',
  'path',
  'rect',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'text',
  'tspan',
  'defs',
  'marker',
  'lineargradient',
  'radialgradient',
  'stop',
  'clippath',
  'mask',
  'pattern',
  'title',
  'desc',
  'style',
]);

const ALLOWED_SVG_ATTRS = new Set([
  'id',
  'class',
  'viewbox',
  'width',
  'height',
  'x',
  'y',
  'x1',
  'y1',
  'x2',
  'y2',
  'cx',
  'cy',
  'r',
  'rx',
  'ry',
  'd',
  'points',
  'transform',
  'fill',
  'fill-opacity',
  'fill-rule',
  'stroke',
  'stroke-width',
  'stroke-dasharray',
  'stroke-dashoffset',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-miterlimit',
  'stroke-opacity',
  'opacity',
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'text-anchor',
  'dominant-baseline',
  'alignment-baseline',
  'dy',
  'dx',
  'marker-end',
  'marker-start',
  'marker-mid',
  'markerwidth',
  'markerheight',
  'markerunits',
  'refx',
  'refy',
  'orient',
  'offset',
  'stop-color',
  'stop-opacity',
  'gradientunits',
  'gradienttransform',
  'clip-path',
  'clip-rule',
  'mask',
  'preserveaspectratio',
  'text-decoration',
  'letter-spacing',
  'xml:space',
  'data-p',
  'role',
  'aria-roledescription',
  'aria-label',
  'xmlns',
]);

const ALLOWED_STYLE_PROPS = new Set([
  'fill',
  'fill-opacity',
  'stroke',
  'stroke-width',
  'stroke-dasharray',
  'stroke-opacity',
  'opacity',
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'text-anchor',
  'dominant-baseline',
  'max-width',
  'display',
  'visibility',
  'color',
  'background-color',
]);

// Mermaid 13 stores diagram theme colors in root custom properties (--_mb, --_l, --_pi1, --mermaid-*).
const ALLOWED_MERMAID_CSS_VAR_RE = /^--(?:_[a-zA-Z0-9-]{1,32}|mermaid-[a-zA-Z0-9-]{1,48})$/;

const UNSAFE_CSS_BLOCK_RE =
  /@import|@font-face|url\s*\(\s*['"]?(?!#)|image-set\s*\(|-webkit-image-set\s*\(|cross-fade\s*\(|image\s*\(|src\s*\(|element\s*\(|expression\s*\(|javascript:|vbscript:|data:|behavior\s*:|-moz-binding/gi;

const UNSAFE_CSS_VAL_RE =
  /\\|\/\*|url\s*\(\s*['"]?(?!#)|@import|@font-face|image-set\s*\(|-webkit-image-set\s*\(|cross-fade\s*\(|image\s*\(|src\s*\(|element\s*\(|expression\s*\(|javascript:|vbscript:|data:|behavior\s*:|-moz-binding/i;

const SAFE_DATA_P_RE = /^[A-Za-z_][\w-]{0,63}$/;
const SAFE_SVG_ID_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,127}$/;

let mermaidLoader: Promise<typeof import('mermaid')> | null = null;
let configuredTheme: 'dark' | 'light' | null = null;
let renderSeq = 0;
let sanitizeSeq = 0;

export function getCspNonce(doc: Document = document): string {
  return doc.querySelector('app-root')?.getAttribute('ngCspNonce') ?? '';
}

function splitCssSelectors(prelude: string): string[] {
  const out: string[] = [];
  let cur = '';
  let paren = 0;
  let bracket = 0;
  let quote: '' | '"' | "'" = '';
  for (let i = 0; i < prelude.length; i++) {
    const ch = prelude[i];
    if (quote) {
      if (ch === '\\' && i + 1 < prelude.length) {
        const step = prelude[i + 1] === '\r' && prelude[i + 2] === '\n' ? 2 : 1;
        cur += prelude.slice(i, i + 1 + step);
        i += step;
        continue;
      }
      cur += ch;
      if (ch === quote || ch === '\n' || ch === '\r' || ch === '\f') quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '(') paren++;
    else if (ch === ')' && paren > 0) paren--;
    else if (ch === '[') bracket++;
    else if (ch === ']' && bracket > 0) bracket--;
    else if (ch === ',' && paren === 0 && bracket === 0) {
      out.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

function scopeSingleSelector(rawSel: string, scopeId: string): string {
  const sel = rawSel.trim();
  if (!sel) return '';
  const prefix = `#${scopeId}`;
  if (sel.startsWith(prefix)) {
    const next = sel.charAt(prefix.length);
    if (!next || !/[a-zA-Z0-9_-]/.test(next)) {
      return sel;
    }
  }
  if (/^:root(?![a-zA-Z0-9_-])/i.test(sel)) {
    return `${prefix}${sel.slice(5)}`;
  }
  if (/^svg(?![a-zA-Z0-9_-])/i.test(sel)) {
    return `${prefix}${sel.slice(3)}`;
  }
  return `${prefix} ${sel}`;
}

export function scopeSvgCss(css: string, scopeId: string): string {
  if (!css || !SAFE_SVG_ID_RE.test(scopeId)) return '';
  const out: string[] = [];
  let i = 0;
  const n = css.length;

  while (i < n) {
    while (i < n && (/\s/.test(css[i]) || css[i] === ';')) i++;
    if (i >= n) break;

    const preludeStart = i;
    let quote: '' | '"' | "'" = '';
    while (i < n) {
      const ch = css[i];
      if (quote) {
        if (ch === '\\' && i + 1 < n) {
          i += css[i + 1] === '\r' && css[i + 2] === '\n' ? 3 : 2;
          continue;
        }
        if (ch === quote || ch === '\n' || ch === '\r' || ch === '\f') quote = '';
        i++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        i++;
        continue;
      }
      if (ch === '{' || ch === ';') break;
      i++;
    }
    if (i >= n) break;
    const term = css[i];
    const prelude = css.slice(preludeStart, i).trim();
    i++; // consume '{' or ';'

    if (term === ';') {
      // Drop statement at-rules (@charset, @namespace, etc.)
      continue;
    }

    const bodyStart = i;
    let depth = 1;
    quote = '';
    while (i < n && depth > 0) {
      const ch = css[i];
      if (quote) {
        if (ch === '\\' && i + 1 < n) {
          i += css[i + 1] === '\r' && css[i + 2] === '\n' ? 3 : 2;
          continue;
        }
        if (ch === quote || ch === '\n' || ch === '\r' || ch === '\f') quote = '';
        i++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        i++;
        continue;
      }
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
      i++;
    }
    const body = css.slice(bodyStart, depth === 0 ? i - 1 : i);
    if (!prelude) continue;

    if (prelude.startsWith('@')) {
      const m = prelude.match(/^@([a-z0-9_-]+)/i);
      const name = (m?.[1] ?? '').toLowerCase();
      if (name === 'keyframes' || name === '-webkit-keyframes') {
        out.push(`${prelude}{${body}}`);
      } else if (name === 'media' || name === 'supports' || name === 'layer' || name === 'container') {
        out.push(`${prelude}{${scopeSvgCss(body, scopeId)}}`);
      }
      continue;
    }

    const scoped = splitCssSelectors(prelude)
      .map((s) => scopeSingleSelector(s, scopeId))
      .filter(Boolean)
      .join(', ');
    if (scoped) {
      out.push(`${scoped}{${body}}`);
    }
  }

  return out.join('\n');
}

export function sanitizeSvgCss(css: string, scopeId?: string): string {
  let cur = css || '';
  for (let i = 0; i < 20; i++) {
    const next = cur
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\*|\*\//g, '')
      .replace(/\\/g, '')
      .replace(UNSAFE_CSS_BLOCK_RE, ' ');
    if (next === cur) break;
    cur = next;
  }
  return scopeId ? scopeSvgCss(cur, scopeId) : cur;
}

export function applySafeSvgCssom(el: SVGElement, rawStyle: string): void {
  const styleObj = el.style;
  if (!styleObj) return;
  for (const part of rawStyle.split(';')) {
    const idx = part.indexOf(':');
    if (idx <= 0) continue;
    const rawProp = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!rawProp || !val) continue;
    const isCustom = ALLOWED_MERMAID_CSS_VAR_RE.test(rawProp);
    const prop = isCustom ? rawProp : rawProp.toLowerCase();
    if (!isCustom && !ALLOWED_STYLE_PROPS.has(prop)) continue;
    if (UNSAFE_CSS_VAL_RE.test(val)) continue;
    styleObj.setProperty(prop, val);
  }
}

function isSafeFragmentUrl(val: string): boolean {
  return /^url\(\s*['"]?#[a-zA-Z0-9_.:-]+\s*['"]?\s*\)$/.test(val.trim());
}

export function isAllowedSvgAttr(name: string, value: string): boolean {
  const lower = name.toLowerCase();
  if (lower.startsWith('on') || lower === 'href' || lower === 'xlink:href' || lower === 'style') {
    return false;
  }
  if (!ALLOWED_SVG_ATTRS.has(lower)) {
    return false;
  }
  if (lower === 'data-p') {
    return SAFE_DATA_P_RE.test(value);
  }
  if (lower === 'marker-end' || lower === 'marker-start' || lower === 'marker-mid' || lower === 'clip-path' || lower === 'mask') {
    if (value && value !== 'none' && !isSafeFragmentUrl(value)) return false;
  }
  if (/url\s*\(/i.test(value) && !isSafeFragmentUrl(value)) {
    return false;
  }
  return true;
}

function cloneSafeSvgNode(src: Node, doc: Document, nonce: string, scopeId: string): Node | null {
  if (src.nodeType === Node.TEXT_NODE) {
    return doc.createTextNode(src.textContent ?? '');
  }
  if (src.nodeType !== Node.ELEMENT_NODE) {
    return null;
  }
  const el = src as Element;
  const tagLower = el.localName.toLowerCase();
  if (!ALLOWED_SVG_TAGS.has(tagLower)) {
    return null;
  }
  const out = doc.createElementNS(SVG_NS, el.localName);
  if (tagLower === 'style') {
    if (nonce) out.setAttribute('nonce', nonce);
    out.textContent = sanitizeSvgCss(el.textContent ?? '', scopeId);
    return out;
  }
  for (const attr of Array.from(el.attributes)) {
    const lower = attr.name.toLowerCase();
    if (lower === 'style') {
      applySafeSvgCssom(out as SVGElement, attr.value);
      continue;
    }
    if (!isAllowedSvgAttr(attr.name, attr.value)) {
      continue;
    }
    out.setAttribute(attr.name, attr.value);
  }
  for (const child of Array.from(el.childNodes)) {
    const c = cloneSafeSvgNode(child, doc, nonce, scopeId);
    if (c) out.appendChild(c);
  }
  return out;
}

export function sanitizeMermaidSvg(
  svgMarkup: string,
  doc: Document = document,
  nonce: string = getCspNonce(doc),
): SVGSVGElement | null {
  const parser = new DOMParser();
  const parsed = parser.parseFromString(svgMarkup, 'image/svg+xml');
  if (parsed.querySelector('parsererror')) {
    return null;
  }
  const root = parsed.documentElement;
  if (!root || root.localName.toLowerCase() !== 'svg') {
    return null;
  }
  const rawId = (root.getAttribute('id') ?? '').trim();
  const scopeId = SAFE_SVG_ID_RE.test(rawId) ? rawId : `lk-svg-${++sanitizeSeq}`;
  const safe = cloneSafeSvgNode(root, doc, nonce, scopeId);
  if (!safe || safe.nodeType !== Node.ELEMENT_NODE) {
    return null;
  }
  const svgEl = safe as SVGSVGElement;
  svgEl.setAttribute('id', scopeId);
  svgEl.setAttribute('xmlns', SVG_NS);
  return svgEl;
}

export function serializeCleanSvg(svgEl: SVGSVGElement): string {
  const clone = svgEl.cloneNode(true) as SVGSVGElement;
  // Strip runtime CSP nonce before writing downloadable SVG file
  clone.querySelectorAll('style[nonce]').forEach((s) => s.removeAttribute('nonce'));
  return new XMLSerializer().serializeToString(clone);
}

async function loadMermaid(theme: 'dark' | 'light') {
  if (!mermaidLoader) {
    mermaidLoader = import('mermaid').catch((err) => {
      mermaidLoader = null;
      throw err;
    });
  }
  const mod = await mermaidLoader;
  const m = mod.default;
  if (configuredTheme !== theme) {
    m.initialize({
      startOnLoad: false,
      securityLevel: 'stricter',
      imageLabels: false,
      suppressErrorRendering: true,
      theme: theme === 'dark' ? 'dark' : 'default',
    });
    configuredTheme = theme;
  }
  return m;
}

export interface MermaidRenderResult {
  svg: SVGSVGElement | null;
  error: string | null;
}

export async function renderMermaidToSafeSvg(
  source: string,
  theme: 'dark' | 'light',
  doc: Document = document,
  nonce: string = getCspNonce(doc),
): Promise<MermaidRenderResult> {
  const code = (source ?? '').trim();
  if (!code) {
    return { svg: null, error: 'Empty Mermaid diagram' };
  }
  try {
    const m = await loadMermaid(theme);
    const id = `lk-mmd-${++renderSeq}`;
    const { svg } = await m.render(id, code);
    const clean = sanitizeMermaidSvg(svg, doc, nonce);
    if (!clean) {
      return { svg: null, error: 'Could not sanitize rendered diagram SVG' };
    }
    return { svg: clean, error: null };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e || 'Mermaid syntax error');
    return { svg: null, error: msg.slice(0, 320) };
  }
}

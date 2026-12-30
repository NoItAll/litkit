/**
 * Offline CSP-safe LaTeX -> native MathML Core renderer using Temml.
 * Zero raw HTML injection, zero inline style attributes, strict MathML Core allowlist.
 */
import temml from 'temml';

const MATHML_NS = 'http://www.w3.org/1998/Math/MathML';
const FORBIDDEN_TEX_RE =
  /(?<!\\)(?:\\{2})*\\(?:style|bbox|mmltoken|require|href|url|htmlStyle|htmlClass|htmlId|htmlData|includegraphics)(?![a-zA-Z])/i;

const ALLOWED_MATHML_TAGS = new Set([
  'math',
  'mrow',
  'mi',
  'mn',
  'mo',
  'ms',
  'mtext',
  'mspace',
  'mfrac',
  'msqrt',
  'mroot',
  'msub',
  'msup',
  'msubsup',
  'munder',
  'mover',
  'munderover',
  'mmultiscripts',
  'mprescripts',
  'none',
  'mtable',
  'mtr',
  'mtd',
  'mstyle',
  'mpadded',
  'mphantom',
  'menclose',
  'semantics',
  'annotation',
]);

const ALLOWED_MATHML_ATTRS = new Set([
  'xmlns',
  'display',
  'mathvariant',
  'mathsize',
  'mathcolor',
  'mathbackground',
  'stretchy',
  'symmetric',
  'maxsize',
  'minsize',
  'largeop',
  'movablelimits',
  'accent',
  'accentunder',
  'lspace',
  'rspace',
  'fence',
  'separator',
  'form',
  'linethickness',
  'width',
  'height',
  'depth',
  'voffset',
  'columnalign',
  'rowalign',
  'columnspacing',
  'rowspacing',
  'columnlines',
  'rowlines',
  'frame',
  'framespacing',
  'equalrows',
  'equalcolumns',
  'displaystyle',
  'scriptlevel',
  'notation',
  'class',
  'dir',
  'encoding',
]);

const ALLOWED_CSS_PROPS = new Set([
  'padding',
  'padding-left',
  'padding-right',
  'padding-top',
  'padding-bottom',
  'margin',
  'margin-left',
  'margin-right',
  'margin-top',
  'margin-bottom',
  'width',
  'min-width',
  'height',
  'font-size',
  'font-weight',
  'font-style',
  'color',
  'background-color',
  'border',
  'border-top',
  'border-bottom',
  'border-left',
  'border-right',
  'vertical-align',
  'text-align',
  'display',
  'transform',
]);

const UNSAFE_CSS_VAL_RE =
  /url\s*\(|@import|@font-face|image-set\s*\(|-webkit-image-set\s*\(|cross-fade\s*\(|image\s*\(|src\s*\(|element\s*\(|expression\s*\(|javascript:|vbscript:|data:|behavior\s*:|-moz-binding|\/\*|\\/i;

export function isSafeMathCssValue(val: string): boolean {
  const trimmed = (val ?? '').trim();
  return Boolean(trimmed) && !UNSAFE_CSS_VAL_RE.test(trimmed);
}

export interface MathRenderResult {
  node: Node | null;
  error: string | null;
}

function applySafeCssom(el: Element, rawStyle: string): void {
  const styleObj = (el as HTMLElement | MathMLElement).style;
  if (!styleObj) return;
  for (const part of rawStyle.split(';')) {
    const idx = part.indexOf(':');
    if (idx <= 0) continue;
    const prop = part.slice(0, idx).trim().toLowerCase();
    const val = part.slice(idx + 1).trim();
    if (!ALLOWED_CSS_PROPS.has(prop) || !isSafeMathCssValue(val)) continue;
    styleObj.setProperty(prop, val);
  }
}

function cloneSafeMathNode(src: Node, doc: Document): Node | null {
  if (src.nodeType === Node.TEXT_NODE) {
    return doc.createTextNode(src.textContent ?? '');
  }
  if (src.nodeType !== Node.ELEMENT_NODE) {
    return null;
  }
  const el = src as Element;
  const tag = el.localName.toLowerCase();
  if (tag === 'span') {
    const out = doc.createElement('span');
    const cls = el.getAttribute('class');
    if (cls) out.setAttribute('class', cls);
    const st = el.getAttribute('style');
    if (st) applySafeCssom(out, st);
    for (const child of Array.from(el.childNodes)) {
      const c = cloneSafeMathNode(child, doc);
      if (c) out.appendChild(c);
    }
    return out;
  }
  if (!ALLOWED_MATHML_TAGS.has(tag)) {
    return null;
  }
  // Drop annotation raw TeX nodes unless needed (keep visual tree clean)
  if (tag === 'annotation') {
    return null;
  }
  const out = doc.createElementNS(MATHML_NS, tag);
  for (const attr of Array.from(el.attributes)) {
    const name = attr.name.toLowerCase();
    if (name === 'style') {
      applySafeCssom(out, attr.value);
      continue;
    }
    if (name.startsWith('on') || name.includes('href')) continue;
    if (ALLOWED_MATHML_ATTRS.has(name)) {
      out.setAttribute(attr.name, attr.value);
    }
  }
  for (const child of Array.from(el.childNodes)) {
    const c = cloneSafeMathNode(child, doc);
    if (c) out.appendChild(c);
  }
  if (tag === 'mi' && out.getAttribute('mathvariant') !== 'normal') {
    const txt = (out.textContent ?? '').trim();
    if (/^[a-zA-Z\u0370-\u03FF]$/u.test(txt)) {
      const existingCls = out.getAttribute('class');
      out.setAttribute('class', existingCls ? `${existingCls} lk-mi-italic` : 'lk-mi-italic');
    }
  }
  return out;
}

export function validateTexSafety(tex: string): string | null {
  if (FORBIDDEN_TEX_RE.test(tex)) {
    return 'Disallowed LaTeX macro (remote/style macros are blocked for security)';
  }
  return null;
}

export function compileMathToDom(
  tex: string,
  displayMode: boolean,
  doc: Document = document,
): MathRenderResult {
  const clean = (tex ?? '').trim();
  if (!clean) {
    return { node: null, error: null };
  }
  const safetyErr = validateTexSafety(clean);
  if (safetyErr) {
    return { node: null, error: safetyErr };
  }
  let xml = '';
  try {
    xml = temml.renderToString(clean, {
      displayMode,
      xml: true,
      trust: false,
      strict: false,
      throwOnError: true,
      maxExpand: 200,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'Invalid LaTeX expression';
    return { node: null, error: msg.replace(/^Temml parse error:\s*/i, '') };
  }

  try {
    const parser = new DOMParser();
    const parsed = parser.parseFromString(xml, 'application/xml');
    if (parsed.querySelector('parsererror')) {
      return { node: null, error: 'Could not parse rendered MathML' };
    }
    const root = parsed.documentElement;
    if (!root) {
      return { node: null, error: 'Empty MathML output' };
    }
    const safeNode = cloneSafeMathNode(root, doc);
    if (!safeNode) {
      return { node: null, error: 'MathML contained no safe elements' };
    }
    return { node: safeNode, error: null };
  } catch (e) {
    return { node: null, error: e instanceof Error ? e.message : 'MathML parse error' };
  }
}

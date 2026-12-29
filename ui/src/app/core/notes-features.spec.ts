import '@angular/compiler';
import { Location } from '@angular/common';
import { ElementRef, Injector, runInInjectionContext, signal } from '@angular/core';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { BehaviorSubject, of } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NotePaneComponent, resolveNoteEditorMode } from '../features/synth/note-pane.component';
import { SynthComponent } from '../features/synth/synth.component';
import { ApiService } from './api.service';
import { CiteModalService } from './cite-modal.service';
import { EventsService } from './events.service';
import { GlobalSearchService } from './global-search.service';
import {
  FakeDestroyRef,
  baseAngularProviders,
  installRelativeRequest,
  jsonResponse,
  restoreRequest,
  withMockBrowserEnv,
} from './test-harness';
import { ToastService } from './toast.service';
import { UnsavedNotesService } from './unsaved-notes.service';
import { WorkspaceStateService } from './workspace-state.service';
import { isSafeMathCssValue, validateTexSafety } from './math-renderer';
import { MATH_SYMBOLS, MERMAID_TEMPLATES, filterMathSymbols } from './math-symbols';
import { computePrefixLinesChanges, computeWrapEdit } from './markdown-ast';
import { applySafeSvgCssom, isAllowedSvgAttr, sanitizeSvgCss, scopeSvgCss } from './mermaid-sanitizer';
import { computeTextDiff, diffWords } from './text-diff';
import { expandCollectionDescendants, extractError, kindLabel, slugify } from './ui-utils';

describe('math safety & symbol catalog', () => {
  it('blocks dangerous LaTeX macros while allowing standard math', () => {
    expect(validateTexSafety('\\alpha + \\frac{1}{2} = \\sum_{i=1}^n x_i')).toBeNull();
    expect(validateTexSafety('\\style{background:url(https://evil.example)}{x}')).not.toBeNull();
    expect(validateTexSafety('\\require{https://evil.example}')).not.toBeNull();
    expect(validateTexSafety('\\href{javascript:alert(1)}{click}')).not.toBeNull();
    expect(validateTexSafety('\\bbox[background:red]{x}')).not.toBeNull();
  });

  it('filters mathematical symbols by name, latex, and keywords', () => {
    expect(MATH_SYMBOLS.length).toBeGreaterThan(100);
    expect(filterMathSymbols('approx').some((s) => s.tex === '\\approx')).toBe(true);
    expect(filterMathSymbols('for all').some((s) => s.tex === '\\forall')).toBe(true);
    expect(filterMathSymbols('gaussian', 'stats').some((s) => s.tex.includes('\\mathcal{N}'))).toBe(true);
    expect(MERMAID_TEMPLATES.length).toBeGreaterThanOrEqual(5);
  });
});

describe('mermaid CSS sanitizer', () => {
  it('strips remote urls, @import, and javascript from SVG stylesheets while keeping fragment urls', () => {
    const css = '@import "https://evil.example/a.css"; .node { fill: url(https://evil.example/x); marker-end: url(#arrow); }';
    const clean = sanitizeSvgCss(css);
    expect(clean).not.toContain('@import');
    expect(clean).not.toContain('url(https://');
    expect(clean).toContain('url(#arrow)');
  });

  it('blocks CSS comment and backslash escape obfuscation', () => {
    const obfuscated =
      '.a { fill: u/*x*/rl(https://evil.example/a); background: u\\72l(https://evil.example/b); } /* unclosed';
    const clean = sanitizeSvgCss(obfuscated);
    expect(clean).not.toContain('/*');
    expect(clean).not.toContain('\\');
    expect(clean.toLowerCase()).not.toContain('url(https://');
  });

  it('strips @font-face, image-set, cross-fade, image, src, element, and multi-layer obfuscated directives', () => {
    const css = [
      '@font-face { font-family: x; src: url("https://evil.example/f.woff2"); }',
      '.a { background: image-set(url("https://evil.example/a.png") 1x); }',
      '.b { background: cross-fade(url(https://evil.example/a), url(https://evil.example/b), 50%); }',
      '.c { background: u/\\*x*\\/rl(https://evil.example/c); }',
      '.d { background: image("https://evil.example/d.png"); }',
      '.e { background: src("https://evil.example/e.png"); }',
      '.f { background: element(#secret); }',
    ].join(' ');
    const clean = sanitizeSvgCss(css).toLowerCase();
    expect(clean).not.toContain('@font-face');
    expect(clean).not.toContain('image-set(');
    expect(clean).not.toContain('cross-fade(');
    expect(clean).not.toContain('image(');
    expect(clean).not.toContain('src(');
    expect(clean).not.toContain('element(');
    expect(clean).not.toContain('url(https://');
    expect(clean).not.toContain('url("https://');
  });

  it('scopes unscoped CSS selectors to the SVG root ID while preserving Mermaid rules and keyframes', () => {
    const css = [
      '@charset "utf-8";',
      ':root { --leak: red; }',
      'body, .node rect { fill: #eee; }',
      '#lk-mmd-1 { font-size: 14px; }',
      '#lk-mmd-1 .edgeLabel { color: #111; }',
      '#lk-mmd-10 .other { color: #222; }',
      '@keyframes dash { to { stroke-dashoffset: 0; } }',
      '@media (prefers-color-scheme: dark) { .label { fill: #fff; } }',
      '@property --evil { syntax: "*"; inherits: true; }',
    ].join('\n');
    const scoped = scopeSvgCss(css, 'lk-mmd-1');
    expect(scoped).not.toContain('@charset');
    expect(scoped).not.toContain('@property');
    expect(scoped).toContain('#lk-mmd-1{ --leak: red; }');
    expect(scoped).toContain('#lk-mmd-1 body, #lk-mmd-1 .node rect{ fill: #eee; }');
    expect(scoped).toContain('#lk-mmd-1{ font-size: 14px; }');
    expect(scoped).toContain('#lk-mmd-1 .edgeLabel{ color: #111; }');
    expect(scoped).toContain('#lk-mmd-1 #lk-mmd-10 .other{ color: #222; }');
    expect(scoped).toContain('@keyframes dash{ to { stroke-dashoffset: 0; } }');
    expect(scoped).toContain('@media (prefers-color-scheme: dark){#lk-mmd-1 .label{ fill: #fff; }}');
  });

  it('prevents newline-in-string CSS scoping breakouts and rejects non-identifier scope IDs', () => {
    const breakout = '.a { content: "\n} body { display: none; } .x { content: "';
    const scoped = sanitizeSvgCss(breakout, 'lk-mmd-1');
    expect(scoped).toContain('#lk-mmd-1 body{ display: none; }');
    expect(scoped).not.toMatch(/(?:^|\n)\s*body\s*\{/);

    const crBreakout = ".a { content: '\r} body { opacity: 0; } .x { content: '";
    const crScoped = sanitizeSvgCss(crBreakout, 'lk-mmd-1');
    expect(crScoped).toContain('#lk-mmd-1 body{ opacity: 0; }');
    expect(crScoped).not.toMatch(/(?:^|\n)\s*body\s*\{/);

    const ffBreakout = '.a { content: "\f} body { visibility: hidden; } .x { content: "';
    const ffScoped = sanitizeSvgCss(ffBreakout, 'lk-mmd-1');
    expect(ffScoped).toContain('#lk-mmd-1 body{ visibility: hidden; }');
    expect(ffScoped).not.toMatch(/(?:^|\n)\s*body\s*\{/);

    const preludeBreakout = '[data-x="\n], body { display: none; }';
    const preludeScoped = scopeSvgCss(preludeBreakout, 'lk-mmd-1');
    expect(preludeScoped).toContain('#lk-mmd-1 body{ display: none; }');
    expect(preludeScoped).not.toMatch(/(?:^|,\s*)body\s*\{/);

    const braceBreakout = '[data-x="\n] { color: red; } body { display: none; }';
    const braceScoped = scopeSvgCss(braceBreakout, 'lk-mmd-1');
    expect(braceScoped).toContain('#lk-mmd-1 body{ display: none; }');
    expect(braceScoped).not.toMatch(/(?:^|\n)\s*body\s*\{/);

    // IDs containing '.' or ':' must never be used as raw #id CSS scopes
    expect(scopeSvgCss('body { display: none; }', 'foo.bar')).toBe('');
    expect(scopeSvgCss('body { display: none; }', 'foo:hover')).toBe('');
    expect(scopeSvgCss('body { display: none; }', 'lk-mmd_1')).toBe('#lk-mmd_1 body{ display: none; }');
  });

  it('UI-SEC-1: rejects root-level sibling-combinator escapes in scopeSvgCss while preserving in-SVG sibling selectors', () => {
    // Root-level sibling combinator escapes must be dropped
    expect(scopeSvgCss('svg ~ * { display: none; }', 'lk-mmd-1')).toBe('');
    expect(scopeSvgCss(':root + div { display: none; }', 'lk-mmd-1')).toBe('');
    expect(scopeSvgCss('#lk-mmd-1 ~ * { display: none; }', 'lk-mmd-1')).toBe('');
    expect(scopeSvgCss('#lk-mmd-1.active + div { display: none; }', 'lk-mmd-1')).toBe('');
    expect(scopeSvgCss(':root:not(.x) ~ body { display: none; }', 'lk-mmd-1')).toBe('');
    expect(scopeSvgCss('svg:is(.a) ~ * { display: none; }', 'lk-mmd-1')).toBe('');
    expect(scopeSvgCss('svg ~ .a > .b { display: none; }', 'lk-mmd-1')).toBe('');
    expect(scopeSvgCss('svg~* { display: none; }', 'lk-mmd-1')).toBe('');
    expect(scopeSvgCss('~ * { display: none; }', 'lk-mmd-1')).toBe('');
    expect(scopeSvgCss('+ div { display: none; }', 'lk-mmd-1')).toBe('');

    // Mixed comma-separated prelude: drop malicious selector, keep safe selector
    expect(scopeSvgCss('svg ~ *, .node { fill: red; }', 'lk-mmd-1')).toBe('#lk-mmd-1 .node{ fill: red; }');

    // Sibling combinators inside the SVG subtree (after descendant or child combinator) remain valid
    expect(scopeSvgCss('#lk-mmd-1 > g + rect { fill: #eee; }', 'lk-mmd-1')).toBe('#lk-mmd-1 > g + rect{ fill: #eee; }');
    expect(scopeSvgCss('#lk-mmd-1 .node ~ .edge { stroke: #333; }', 'lk-mmd-1')).toBe('#lk-mmd-1 .node ~ .edge{ stroke: #333; }');
    expect(scopeSvgCss('svg .a + .b { opacity: 0.5; }', 'lk-mmd-1')).toBe('#lk-mmd-1 .a + .b{ opacity: 0.5; }');
    expect(scopeSvgCss(':root[data-a="1+2"] .node { fill: #000; }', 'lk-mmd-1')).toBe('#lk-mmd-1[data-a="1+2"] .node{ fill: #000; }');
    expect(scopeSvgCss('svg:nth-child(2n+1) g { fill: #111; }', 'lk-mmd-1')).toBe('#lk-mmd-1:nth-child(2n+1) g{ fill: #111; }');
  });

  it('UI2-1: blocks CSS Nesting escape blocks inside style rule bodies while preserving flat rules and at-rules', () => {
    expect(scopeSvgCss('svg { body:has(&) { display: none !important; } }', 'lk-mmd-1')).toBe('');
    expect(scopeSvgCss('svg { & ~ * { display: none; } }', 'lk-mmd-1')).toBe('');
    expect(scopeSvgCss('svg { @scope (body) { * { color: red; } } }', 'lk-mmd-1')).toBe('');

    // Mixed rule: keep safe flat declarations, strip nested escape block
    const mixed = scopeSvgCss('svg { fill: red; body:has(&) { display: none; } stroke: blue; }', 'lk-mmd-1');
    expect(mixed).toContain('fill: red;');
    expect(mixed).toContain('stroke: blue;');
    expect(mixed).not.toContain('body:has');
    expect(mixed).not.toContain('display: none');

    // Quoted braces inside flat declaration values and valid at-rules stay intact
    expect(scopeSvgCss('.node { content: "{ok}"; fill: #eee; }', 'lk-mmd-1')).toBe(
      '#lk-mmd-1 .node{ content: "{ok}"; fill: #eee; }',
    );
    expect(scopeSvgCss('@keyframes dash { to { stroke-dashoffset: 0; } }', 'lk-mmd-1')).toBe(
      '@keyframes dash{ to { stroke-dashoffset: 0; } }',
    );
    expect(scopeSvgCss('@media (prefers-color-scheme: dark) { .label { fill: #fff; } }', 'lk-mmd-1')).toBe(
      '@media (prefers-color-scheme: dark){#lk-mmd-1 .label{ fill: #fff; }}',
    );
    expect(scopeSvgCss('@supports (display: grid) { svg { & ~ * { display: none; } } }', 'lk-mmd-1')).not.toContain(
      'display: none',
    );
  });

  it('rejects dangerous CSS functions in applySafeSvgCssom while allowing safe styles', () => {
    const props = new Map<string, string>();
    const fakeEl = {
      style: {
        setProperty(k: string, v: string) {
          props.set(k, v);
        },
      },
    } as unknown as SVGElement;
    applySafeSvgCssom(
      fakeEl,
      [
        'fill: #333',
        'stroke: url(#grad1)',
        'color: image("https://evil.example/a.png")',
        'background-color: src("https://evil.example/b.png")',
        'opacity: element(#x)',
        'font-size: 12px /* comment */',
      ].join('; '),
    );
    expect(props.get('fill')).toBe('#333');
    expect(props.get('stroke')).toBe('url(#grad1)');
    expect(props.has('color')).toBe(false);
    expect(props.has('background-color')).toBe(false);
    expect(props.has('opacity')).toBe(false);
    expect(props.has('font-size')).toBe(false);
  });

  it('allows Mermaid 13 custom properties (--_*, --mermaid-*) while rejecting unsafe values and arbitrary custom vars', () => {
    const props = new Map<string, string>();
    const fakeEl = {
      style: {
        setProperty(k: string, v: string) {
          props.set(k, v);
        },
      },
    } as unknown as SVGElement;
    applySafeSvgCssom(
      fakeEl,
      [
        '--_mb: #ececff',
        '--_l: #333333',
        '--_pi1: hsl(240, 100%, 86%)',
        '--mermaid-font-family: "trebuchet ms", verdana, sans-serif',
        '--_bad1: url(javascript:alert(1))',
        '--_bad2: url(https://evil.example/x.png)',
        '--_bad3: expression(alert(1))',
        '--_bad4: #fff /* comment */',
        '--_bad5: data:image/svg+xml,<svg/>',
        '--accent: red',
        '--bg: black',
      ].join('; '),
    );
    expect(props.get('--_mb')).toBe('#ececff');
    expect(props.get('--_l')).toBe('#333333');
    expect(props.get('--_pi1')).toBe('hsl(240, 100%, 86%)');
    expect(props.get('--mermaid-font-family')).toBe('"trebuchet ms", verdana, sans-serif');
    expect(props.has('--_bad1')).toBe(false);
    expect(props.has('--_bad2')).toBe(false);
    expect(props.has('--_bad3')).toBe(false);
    expect(props.has('--_bad4')).toBe(false);
    expect(props.has('--_bad5')).toBe(false);
    expect(props.has('--accent')).toBe(false);
    expect(props.has('--bg')).toBe(false);
  });

  it('preserves valid data-p and text/clip SVG attributes while rejecting unsafe values', () => {
    expect(isAllowedSvgAttr('data-p', 'edge_1-a')).toBe(true);
    expect(isAllowedSvgAttr('data-p', '123invalid')).toBe(false);
    expect(isAllowedSvgAttr('data-p', 'bad value')).toBe(false);
    expect(isAllowedSvgAttr('data-p', 'a'.repeat(65))).toBe(false);
    expect(isAllowedSvgAttr('xml:space', 'preserve')).toBe(true);
    expect(isAllowedSvgAttr('clip-rule', 'evenodd')).toBe(true);
    expect(isAllowedSvgAttr('text-decoration', 'underline')).toBe(true);
    expect(isAllowedSvgAttr('letter-spacing', '0.02em')).toBe(true);
    expect(isAllowedSvgAttr('onclick', 'alert(1)')).toBe(false);
    expect(isAllowedSvgAttr('href', 'https://evil.example')).toBe(false);
  });
});

describe('text diff engine', () => {
  it('computes unified, split, and word-level diffs accurately', () => {
    const oldText = 'Line 1\nThe quick brown fox\nLine 3';
    const newText = 'Line 1\nThe fast brown dog\nLine 3\nLine 4';
    const res = computeTextDiff(oldText, newText);
    expect(res.added).toBe(2);
    expect(res.removed).toBe(1);
    expect(res.unified.some((r) => r.kind === 'delete' && r.segments?.some((s) => s.kind === 'delete' && s.text === 'quick'))).toBe(true);
    expect(res.unified.some((r) => r.kind === 'insert' && r.segments?.some((s) => s.kind === 'insert' && s.text === 'fast'))).toBe(true);
    expect(res.split.length).toBeGreaterThanOrEqual(4);

    const w = diffWords('alpha beta gamma', 'alpha delta gamma');
    expect(w.left.some((s) => s.kind === 'delete' && s.text === 'beta')).toBe(true);
    expect(w.right.some((s) => s.kind === 'insert' && s.text === 'delta')).toBe(true);
  });

  it('handles empty strings without spurious empty-line diffs', () => {
    const bothEmpty = computeTextDiff('', '');
    expect(bothEmpty.added).toBe(0);
    expect(bothEmpty.removed).toBe(0);
    expect(bothEmpty.unified).toEqual([]);
    expect(bothEmpty.split).toEqual([]);

    const addedOne = computeTextDiff('', 'First line');
    expect(addedOne.added).toBe(1);
    expect(addedOne.removed).toBe(0);
    expect(addedOne.unified).toHaveLength(1);
    expect(addedOne.unified[0].kind).toBe('insert');

    const removedOne = computeTextDiff('Only line', '');
    expect(removedOne.added).toBe(0);
    expect(removedOne.removed).toBe(1);
    expect(removedOne.unified).toHaveLength(1);
    expect(removedOne.unified[0].kind).toBe('delete');
  });
});

describe('math CSS value safety', () => {
  it('blocks comments and dangerous CSS image/exfiltration functions while allowing safe values', () => {
    expect(isSafeMathCssValue('1.25em')).toBe(true);
    expect(isSafeMathCssValue('#1a2b3c')).toBe(true);
    expect(isSafeMathCssValue('0 0.25em')).toBe(true);
    expect(isSafeMathCssValue('red /* comment */')).toBe(false);
    expect(isSafeMathCssValue('image-set("https://evil.example/a.png" 1x)')).toBe(false);
    expect(isSafeMathCssValue('-webkit-image-set("a.png" 1x)')).toBe(false);
    expect(isSafeMathCssValue('cross-fade(50% red, blue)')).toBe(false);
    expect(isSafeMathCssValue('image("https://evil.example/a.png")')).toBe(false);
    expect(isSafeMathCssValue('src("https://evil.example/a.png")')).toBe(false);
    expect(isSafeMathCssValue('element(#foo)')).toBe(false);
    expect(isSafeMathCssValue('url(https://evil.example/a.png)')).toBe(false);
    expect(isSafeMathCssValue('')).toBe(false);
  });
});

describe('ui-utils helpers', () => {
  it('extracts structured API errors, Error messages, strings, and fallbacks', () => {
    expect(extractError({ error: 'Duplicate slug' }, 'Fallback')).toBe('Duplicate slug');
    expect([{ kind: 'model', model_type: 'process' }, { kind: 'model', model_type: '' }, { kind: 'finding' }].map(kindLabel)).toEqual(['process', 'explanation or process', 'finding']);
    expect(extractError({ detail: [{ msg: 'Field required' }] }, 'Fallback')).toBe('Field required');
    expect(extractError({ detail: 'Not found' }, 'Fallback')).toBe('Not found');
    expect(extractError(new Error('Network down'), 'Fallback')).toBe('Network down');
    expect(extractError('Plain failure', 'Fallback')).toBe('Plain failure');
    expect(extractError(null, 'Fallback')).toBe('Fallback');
    expect(extractError({}, 'Fallback')).toBe('Fallback');
    expect(extractError(undefined)).toBe('Request failed');
  });

  it('slugifies strings cleanly and respects maxLen without trailing hyphens', () => {
    expect(slugify('Hello, World! 2026')).toBe('hello-world-2026');
    expect(slugify('  ---Multi   Spaces--- ')).toBe('multi-spaces');
    expect(slugify('alpha-beta-gamma', 11)).toBe('alpha-beta');
    expect(slugify('___')).toBe('');
  });

  it('expands collection descendants safely including cycles', () => {
    const cols = [
      { id: 'c1', name: 'Root', parent_id: null },
      { id: 'c2', name: 'Child', parent_id: 'c1' },
      { id: 'c3', name: 'Grandchild', parent_id: 'c2' },
      { id: 'c4', name: 'LoopA', parent_id: 'c5' },
      { id: 'c5', name: 'LoopB', parent_id: 'c4' },
      { id: 'c6', name: 'SelfLoop', parent_id: 'c6' },
    ];
    const map = expandCollectionDescendants(cols);
    expect(Array.from(map.get('Root') ?? []).sort()).toEqual(['Child', 'Grandchild', 'Root']);
    expect(Array.from(map.get('Child') ?? []).sort()).toEqual(['Child', 'Grandchild']);
    expect(Array.from(map.get('Grandchild') ?? [])).toEqual(['Grandchild']);
    expect(Array.from(map.get('LoopA') ?? []).sort()).toEqual(['LoopA', 'LoopB']);
    expect(Array.from(map.get('LoopB') ?? []).sort()).toEqual(['LoopA', 'LoopB']);
    expect(Array.from(map.get('SelfLoop') ?? [])).toEqual(['SelfLoop']);
  });
});

describe('note-editor formatting helpers (U4-30)', () => {
  it('toggles bold/italic cleanly without doubling markers and preserves selection', () => {
    const apply = (doc: string, from: number, to: number, b: string, a: string) => {
      const e = computeWrapEdit(doc, from, to, b, a);
      return {
        doc: doc.slice(0, e.changeFrom) + e.insert + doc.slice(e.changeTo),
        from: e.selFrom,
        to: e.selTo,
      };
    };

    const r1 = apply('hello world', 0, 11, '**', '**');
    expect(r1).toEqual({ doc: '**hello world**', from: 2, to: 13 });

    // Second Ctrl+B toggles bold off instead of producing ****hello world****
    const r2 = apply(r1.doc, r1.from, r1.to, '**', '**');
    expect(r2).toEqual({ doc: 'hello world', from: 0, to: 11 });

    // Adding italic inside bold wraps to ***hello world*** and toggles back cleanly
    const r3 = apply(r1.doc, r1.from, r1.to, '*', '*');
    expect(r3).toEqual({ doc: '***hello world***', from: 3, to: 14 });
    const r4 = apply(r3.doc, r3.from, r3.to, '*', '*');
    expect(r4).toEqual({ doc: '**hello world**', from: 2, to: 13 });
  });

  it('replaces heading prefixes and toggles task/quote prefixes across all selected lines', () => {
    // H1 on `## x` replaces heading prefix instead of `# ## x`
    expect(computePrefixLinesChanges([{ from: 0, text: '## Title' }], '# ')).toEqual([
      { from: 0, to: 3, insert: '# ' },
    ]);
    // H1 on `# Title` toggles heading off
    expect(computePrefixLinesChanges([{ from: 0, text: '# Title' }], '# ')).toEqual([
      { from: 0, to: 2, insert: '' },
    ]);
    // Task prefix applies to all selected lines, then toggles off when all have it
    const three = [
      { from: 0, text: 'One' },
      { from: 4, text: 'Two' },
      { from: 8, text: 'Three' },
    ];
    expect(computePrefixLinesChanges(three, '- [ ] ')).toEqual([
      { from: 0, to: 0, insert: '- [ ] ' },
      { from: 4, to: 4, insert: '- [ ] ' },
      { from: 8, to: 8, insert: '- [ ] ' },
    ]);
    const alreadyTasks = [
      { from: 0, text: '- [ ] One' },
      { from: 10, text: '- [x] Two' },
    ];
    expect(computePrefixLinesChanges(alreadyTasks, '- [ ] ')).toEqual([
      { from: 0, to: 6, insert: '' },
      { from: 10, to: 16, insert: '' },
    ]);
  });

  it('uses raw Markdown source mode in Split view and live mode only in Live view', () => {
    expect(resolveNoteEditorMode('live')).toBe('live');
    expect(resolveNoteEditorMode('split')).toBe('source');
    expect(resolveNoteEditorMode('source')).toBe('source');
    expect(resolveNoteEditorMode('preview')).toBe('source');
  });
});

describe('SynthComponent & NotePaneComponent regressions (FF-6, FF-7, FF-12)', () => {
  function makeSynthInjector() {
    return Injector.create({
      providers: [
        ...baseAngularProviders(),
        { provide: ElementRef, useValue: new ElementRef({ querySelector: () => null }) },
        ApiService,
        EventsService,
        ToastService,
        WorkspaceStateService,
        UnsavedNotesService,
        CiteModalService,
        { provide: Location, useValue: { replaceState: vi.fn(), go: vi.fn() } },
        { provide: Router, useValue: { navigate: vi.fn(() => Promise.resolve(true)), navigateByUrl: vi.fn() } },
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: { data: {}, paramMap: convertToParamMap({}), queryParamMap: convertToParamMap({}) },
            paramMap: of(convertToParamMap({})),
            queryParamMap: of(convertToParamMap({})),
          },
        },
      ],
    });
  }

  it('switches rightPaneMode to note on createSidebarNote, submitCreateNoteFromReply, and onSendToNote (FF-6) and syncs model on deleteChat (FF-12)', async () => {
    await withMockBrowserEnv(
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : null;
        const url = req ? req.url : typeof input === 'string' ? input : String(input);
        const method = (req ? req.method : (init?.method ?? 'GET')).toUpperCase();
        if (method === 'PUT' && url.includes('/api/notes/')) {
          return jsonResponse({ id: 'n-1', slug: 'created-note', title: 'Created', body_md: 'Body' });
        }
        if (method === 'POST' && url.includes('/append')) {
          return jsonResponse({ id: 'n-2', slug: 'synth-notes', title: 'Synth Notes', body_md: 'Chunk' });
        }
        if (method === 'DELETE' && url.includes('/api/chats/')) {
          return jsonResponse({ ok: true });
        }
        return jsonResponse([]);
      }) as unknown as typeof fetch,
      async () => {
        const comp = runInInjectionContext(makeSynthInjector(), () => new SynthComponent());

        // FF-6: createSidebarNote switches rightPaneMode from 'viz' to 'note'
        comp.rightPaneMode.set('viz');
        comp.newSidebarNoteTitle = 'Sidebar Note';
        await comp.createSidebarNote();
        expect(comp.rightPaneMode()).toBe('note');

        // FF-6: submitCreateNoteFromReply switches rightPaneMode from 'viz' to 'note'
        comp.rightPaneMode.set('viz');
        comp.newNoteFromReplyTitle = 'Reply Note';
        comp.newNoteFromReplyBody = 'Reply body text';
        await comp.submitCreateNoteFromReply();
        expect(comp.rightPaneMode()).toBe('note');

        // FF-6: onSendToNote switches rightPaneMode from 'viz' to 'note'
        comp.rightPaneMode.set('viz');
        await comp.onSendToNote('Appended passage');
        expect(comp.rightPaneMode()).toBe('note');
      },
    );
  });

  it('syncs selectedModel and selectedThinking to next chat or clears them on deleteChat (FF-12)', async () => {
    await withMockBrowserEnv(
      vi.fn(async () => jsonResponse({ ok: true })) as unknown as typeof fetch,
      async () => {
        const comp = runInInjectionContext(makeSynthInjector(), () => new SynthComponent());
        comp.chats.set([
          { id: 'ch-1', title: 'Chat 1', model: 'anthropic/claude-opus', thinking: 'high', project_id: '' },
          { id: 'ch-2', title: 'Chat 2', model: 'openai/gpt-4o', thinking: 'low', project_id: '' },
        ]);
        comp.activeChatId.set('ch-1');
        comp.selectedModel.set('anthropic/claude-opus');
        comp.selectedThinking.set('high');

        await comp.deleteChat('ch-1');
        expect(comp.activeChatId()).toBe('ch-2');
        expect(comp.selectedModel()).toBe('openai/gpt-4o');
        expect(comp.selectedThinking()).toBe('low');

        await comp.deleteChat('ch-2');
        expect(comp.activeChatId()).toBe('');
        expect(comp.selectedModel()).toBe('');
        expect(comp.selectedThinking()).toBe('');
      },
    );
  });

  it('uses PATCH /api/notes/{ref} in NotePaneComponent.assignNoteProject without PUT body overwrite (FF-7)', async () => {
    const calls: Array<{ method: string; url: string; body: Record<string, unknown> | null }> = [];
    await withMockBrowserEnv(
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : null;
        const url = req ? req.url : typeof input === 'string' ? input : String(input);
        const method = (req ? req.method : (init?.method ?? 'GET')).toUpperCase();
        let body: Record<string, unknown> | null = null;
        if (req && method !== 'GET') {
          try { body = (await req.clone().json()) as Record<string, unknown>; } catch { body = null; }
        }
        calls.push({ method, url, body });
        return jsonResponse({ id: 'n-1', slug: 'my-note', project_id: body?.['project_id'] ?? null });
      }) as unknown as typeof fetch,
      async () => {
        const comp = runInInjectionContext(makeSynthInjector(), () => new NotePaneComponent());
        Object.defineProperty(comp, 'noteSlug', { value: signal('my-note') });

        await comp.assignNoteProject('proj-1');
        await comp.assignNoteProject('');
        const noteCalls = calls.filter((c) => c.url.includes('/api/notes/'));
        expect(noteCalls).toHaveLength(2);
        expect(noteCalls[0]).toMatchObject({ method: 'PATCH', body: { project_id: 'proj-1' } });
        expect(noteCalls[0].url).toContain('/api/notes/my-note');
        expect(noteCalls[1]).toMatchObject({ method: 'PATCH', body: { clear_project: true } });
        expect(noteCalls.some((c) => c.method === 'PUT')).toBe(false);
      },
    );
  });
});

describe('SynthComponent rightPaneMode transitions (UI-SYNTH-1)', () => {
  const origFetch = globalThis.fetch;
  const origDoc = globalThis.document;
  const origES = globalThis.EventSource;
  let destroyRef: FakeDestroyRef;

  beforeEach(() => {
    installRelativeRequest();
    (globalThis as Record<string, unknown>)['EventSource'] = undefined;
    (globalThis as Record<string, unknown>)['document'] = {
      hidden: false,
      activeElement: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    destroyRef = new FakeDestroyRef();
  });

  afterEach(() => {
    destroyRef.destroy();
    globalThis.fetch = origFetch;
    restoreRequest();
    (globalThis as Record<string, unknown>)['document'] = origDoc;
    (globalThis as Record<string, unknown>)['EventSource'] = origES;
    vi.restoreAllMocks();
  });

  it('switches rightPaneMode from figure back to note on bootstrapFromQueryParams, createSidebarNote, submitCreateNoteFromReply, onSendToNote, openNotesPane, and onNoteDevilAdvocate', async () => {
    const json = jsonResponse;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url).pathname;
      if (url === '/api/notes' && req.method === 'GET') {
        return json([{ id: 'n-existing', slug: 'existing-note', title: 'Existing Note', body_md: 'Body', body_hash: 'h1' }]);
      }
      if (url === '/api/chats' && req.method === 'POST') {
        const body = (await req.json()) as Record<string, unknown>;
        return json({ id: 'chat-boot', title: body['title'] ?? 'Spar', scope: body['scope'] ?? {}, messages: [] });
      }
      if (url.startsWith('/api/chats/') && req.method === 'PATCH') {
        const body = (await req.json()) as Record<string, unknown>;
        return json({ id: 'chat-boot', title: 'Spar', scope: {}, messages: [], ...body });
      }
      if (url.startsWith('/api/notes/') && req.method === 'PUT') {
        const slug = url.slice('/api/notes/'.length);
        const body = (await req.json()) as Record<string, unknown>;
        return json({ id: `id-${slug}`, slug, title: body['title'] ?? slug, body_md: body['body_md'] ?? '', body_hash: 'h2' });
      }
      if (url.endsWith('/append') && req.method === 'POST') {
        const slug = url.slice('/api/notes/'.length, -'/append'.length);
        return json({ id: 'n-existing', slug, title: 'Existing Note', body_md: 'Body\n\nAppended', body_hash: 'h3' });
      }
      return json([]);
    }) as unknown as typeof fetch;

    const paramMap$ = new BehaviorSubject(convertToParamMap({}));
    const queryParamMap$ = new BehaviorSubject(convertToParamMap({}));
    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef),
        { provide: ApiService, useClass: ApiService, deps: [] },
        { provide: EventsService, useClass: EventsService, deps: [] },
        { provide: ToastService, useClass: ToastService, deps: [] },
        { provide: UnsavedNotesService, useClass: UnsavedNotesService, deps: [] },
        { provide: GlobalSearchService, useClass: GlobalSearchService, deps: [] },
        { provide: CiteModalService, useValue: { openItem: vi.fn(), openTarget: vi.fn(), openSource: vi.fn(), openNote: vi.fn() } },
        {
          provide: WorkspaceStateService,
          useValue: {
            online: () => true,
            defaultModel: () => '',
            settings: () => null,
            openSettings: vi.fn(),
            queuedChatMessages: () => [],
            setChatQueuePaused: vi.fn(),
            setChatError: vi.fn(),
            clearChatQueue: vi.fn(),
            setChatDraft: vi.fn(),
            markChatInactive: vi.fn(),
          },
        },
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: { data: { initialView: 'split' }, paramMap: convertToParamMap({}), queryParamMap: convertToParamMap({}) },
            paramMap: paramMap$.asObservable(),
            queryParamMap: queryParamMap$.asObservable(),
          },
        },
        { provide: Router, useValue: { navigate: vi.fn() } },
        { provide: Location, useValue: { replaceState: vi.fn(), go: vi.fn() } },
        { provide: ElementRef, useValue: new ElementRef({ querySelector: () => null }) },
      ],
    });

    const synth = runInInjectionContext(injector, () => new SynthComponent());
    try {
      // 1. bootstrapFromQueryParams with note query param opens unsaved draft chat and switches rightPaneMode from 'figure' to 'note'
      synth.rightPaneMode.set('figure');
      synth.stageView.set('chat');
      queryParamMap$.next(convertToParamMap({ note: 'existing-note' }));
      await vi.waitFor(() => expect(synth.activeChatId()).toBe('__draft__'));
      expect(synth.rightPaneMode()).toBe('note');
      expect(synth.activeNoteSlug()).toBe('existing-note');
      expect(synth.stageView()).toBe('split');

      // 2. createSidebarNote switches rightPaneMode from 'figure' to 'note'
      synth.rightPaneMode.set('figure');
      synth.stageView.set('chat');
      synth.newSidebarNoteTitle = 'New Sidebar Note';
      await synth.createSidebarNote();
      expect(synth.rightPaneMode()).toBe('note');
      expect(synth.activeNoteSlug()).toBe('new-sidebar-note');
      expect(synth.stageView()).toBe('note');

      // 3. submitCreateNoteFromReply switches rightPaneMode from 'figure' to 'note'
      synth.rightPaneMode.set('figure');
      synth.stageView.set('chat');
      synth.newNoteFromReplyTitle = 'Reply Note';
      synth.newNoteFromReplyBody = 'Synthesized finding text';
      await synth.submitCreateNoteFromReply();
      expect(synth.rightPaneMode()).toBe('note');
      expect(synth.activeNoteSlug()).toBe('reply-note');
      expect(synth.stageView()).toBe('split');

      // 4. onSendToNote switches rightPaneMode from 'figure' to 'note'
      synth.rightPaneMode.set('figure');
      synth.stageView.set('chat');
      synth.activeNoteSlug.set('existing-note');
      await synth.onSendToNote('Appended finding');
      expect(synth.rightPaneMode()).toBe('note');
      expect(synth.activeNoteSlug()).toBe('existing-note');
      expect(synth.stageView()).toBe('split');

      // 5. openNotesPane switches rightPaneMode from 'figure' to 'note' and opens note stage
      synth.rightPaneMode.set('figure');
      synth.stageView.set('chat');
      synth.openNotesPane();
      expect(synth.rightPaneMode()).toBe('note');
      expect(synth.stageView()).toBe('note');

      // 6. onNoteDevilAdvocate (startSparFromNote) switches rightPaneMode from 'figure' to 'note'
      synth.rightPaneMode.set('figure');
      synth.stageView.set('chat');
      await synth.onNoteDevilAdvocate({
        slug: 'existing-note',
        linkedSourceIds: [],
        projectId: '',
        statement: 'Check this claim',
      });
      expect(synth.rightPaneMode()).toBe('note');
      expect(synth.activeNoteSlug()).toBe('existing-note');
      expect(synth.stageView()).toBe('split');

      await new Promise((r) => setTimeout(r, 10));
    } finally {
      synth.ngOnDestroy();
    }
  });
});

import { describe, expect, it } from 'vitest';
import { cleanWikilinkLabel, figureTargets, parseInline, parseMarkdown } from './markdown-ast';
import { citedItems } from './ui-utils';

describe('markdown-ast safety and features', () => {
  it('blocks remote and protocol-relative images', () => {
    const t1 = parseInline('See ![leak](https://evil.example/a.png)');
    expect(t1.some((t) => t.kind === 'text' && t.text.includes('image blocked'))).toBe(true);
    const t2 = parseInline('See ![proto](//evil.example/b.png)');
    expect(t2.some((t) => t.kind === 'text' && t.text.includes('image blocked'))).toBe(true);
  });

  it('converts external http(s) links to copy-only external_link tokens', () => {
    const t = parseInline('Read [paper](https://example.org/p) and https://example.org/q.');
    const urls = t.filter((x) => x.kind === 'external_link');
    expect(urls).toHaveLength(2);
    expect(urls[0]).toEqual({ kind: 'external_link', label: 'paper', url: 'https://example.org/p' });
    expect(urls[1]).toEqual({ kind: 'external_link', label: 'https://example.org/q', url: 'https://example.org/q' });
  });

  it('keeps raw HTML as inert plain text', () => {
    const blocks = parseMarkdown('<script>alert(1)</script>');
    expect(blocks[0].kind).toBe('paragraph');
    if (blocks[0].kind === 'paragraph') {
      expect(blocks[0].tokens[0]).toEqual({ kind: 'text', text: '<script>alert(1)</script>' });
    }
  });

  it('parses wikilink citations with and without labels', () => {
    const tokens = parseInline('See [[smith-2024#^b12|Smith 2024]] and [[fn-abc123]] and [[rq-01]].');
    const cites = tokens.filter((t) => t.kind === 'cite');
    expect(cites).toEqual([
      { kind: 'cite', target: 'smith-2024#^b12', label: 'Smith 2024' },
      { kind: 'cite', target: 'fn-abc123', label: 'fn-abc123' },
      { kind: 'cite', target: 'rq-01', label: 'rq-01' },
    ]);
  });

  it('finds figures only in paragraphs made up of nothing else', () => {
    expect(figureTargets(parseInline('[[map:sf-1|Sleep]]'))).toEqual(['map:sf-1']);
    expect(figureTargets(parseInline('[[compare:rq-1]] [[viz:flow]]'))).toEqual(['compare:rq-1', 'viz:flow']);
    expect(figureTargets(parseInline('See [[map:sf-1]]'))).toEqual([]);
    expect(figureTargets(parseInline('[[map:sf-1]] [[fn-1]]'))).toEqual([]);
    expect(cleanWikilinkLabel('compare:rq-1')).toBe('Comparison: rq-1');
  });

  it('collects each cited record once', () => {
    expect(citedItems('[[fn-ab12cd34]] and [[sf-00ff00ff|x]], again fn-ab12cd34, not q-ab12cd34 or rq-x')).toEqual(['fn-ab12cd34', 'sf-00ff00ff']);
  });

  it('parses GFM tables with inline tokens', () => {
    const md = [
      '| Paper | Finding |',
      '| --- | --- |',
      '| [[smith-2024]] | **Strong** effect |',
      '| [[doe-2023]] | ~~Null~~ revised |',
    ].join('\n');
    const blocks = parseMarkdown(md);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].kind).toBe('table');
    if (blocks[0].kind === 'table') {
      expect(blocks[0].header).toHaveLength(2);
      expect(blocks[0].rows).toHaveLength(2);
      expect(blocks[0].rows[0][0][0]).toEqual({ kind: 'cite', target: 'smith-2024', label: 'smith-2024' });
      expect(blocks[0].rows[1][1][0]).toEqual({ kind: 'strike', text: 'Null' });
    }
  });

  it('parses ordered lists, unordered lists, horizontal rules, and code blocks with lang', () => {
    const md = [
      '1. First item',
      '2. Second *italic* item',
      '',
      '---',
      '',
      '```python',
      'x = 1',
      '```',
    ].join('\n');
    const blocks = parseMarkdown(md);
    expect(blocks.map((b) => b.kind)).toEqual(['ol', 'hr', 'code']);
    if (blocks[0].kind === 'ol') expect(blocks[0].items).toHaveLength(2);
    if (blocks[2].kind === 'code') {
      expect(blocks[2].lang).toBe('python');
      expect(blocks[2].text).toBe('x = 1');
    }
  });

  it('parses callout blocks', () => {
    const md = '> [!gap] Missing replication\n> Only one lab tested [[fn-001]].';
    const blocks = parseMarkdown(md);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].kind).toBe('callout');
    if (blocks[0].kind === 'callout') {
      expect(blocks[0].calloutType).toBe('gap');
      expect(blocks[0].title).toBe('Missing replication');
      expect(blocks[0].tokens.some((t) => t.kind === 'cite' && t.target === 'fn-001')).toBe(true);
    }
  });

  it('parses inline math, display math blocks, mermaid fences, and task checklists', () => {
    const md = [
      'Inline $\\alpha + \\beta = 1$ here.',
      '',
      '$$',
      '\\sum_{i=1}^n x_i',
      '$$',
      '',
      '```mermaid',
      'flowchart TD',
      '  A --> B',
      '```',
      '',
      '- [x] Done task',
      '- [ ] Open task with [[col:c1|Core]]',
    ].join('\n');
    const blocks = parseMarkdown(md);
    expect(blocks.map((b) => b.kind)).toEqual(['paragraph', 'math_block', 'mermaid', 'task_list']);
    if (blocks[0].kind === 'paragraph') {
      expect(blocks[0].tokens.some((t) => t.kind === 'math_inline' && t.tex === '\\alpha + \\beta = 1')).toBe(true);
    }
    if (blocks[1].kind === 'math_block') {
      expect(blocks[1].tex).toBe('\\sum_{i=1}^n x_i');
    }
    if (blocks[2].kind === 'mermaid') {
      expect(blocks[2].text).toContain('A --> B');
    }
    if (blocks[3].kind === 'task_list') {
      expect(blocks[3].items.map((x) => x.checked)).toEqual([true, false]);
    }
  });

  it('strips internal prefixes from bare wikilink labels while keeping explicit aliases', () => {
    const tokens = parseInline(
      'Links: [[notes/draft-one]], [[col:core]], [[rev:sr-1]], [[viz:map-1]], [[notes/draft-one|Draft One]].',
    );
    const cites = tokens.filter((t) => t.kind === 'cite');
    expect(cites).toEqual([
      { kind: 'cite', target: 'notes/draft-one', label: 'draft-one' },
      { kind: 'cite', target: 'col:core', label: 'core' },
      { kind: 'cite', target: 'rev:sr-1', label: 'sr-1' },
      { kind: 'cite', target: 'viz:map-1', label: 'map-1' },
      { kind: 'cite', target: 'notes/draft-one', label: 'Draft One' },
    ]);
    expect(cleanWikilinkLabel('collection:neuro')).toBe('neuro');
    expect(cleanWikilinkLabel('visualization:net')).toBe('net');
    expect(cleanWikilinkLabel('smith-2024')).toBe('smith-2024');
  });

  it('handles escaped dollar signs inside and outside inline math', () => {
    const inside = parseInline('$\\text{cost} = \\$5$');
    expect(inside).toEqual([{ kind: 'math_inline', tex: '\\text{cost} = \\$5' }]);

    const prose = parseInline('Cost was \\$5 vs \\$10');
    expect(prose.some((t) => t.kind === 'math_inline')).toBe(false);
    expect(prose).toEqual([{ kind: 'text', text: 'Cost was \\$5 vs \\$10' }]);

    const mixed = parseInline('Price \\$5 and $x + y = 1$ total');
    expect(mixed.filter((t) => t.kind === 'math_inline')).toEqual([
      { kind: 'math_inline', tex: 'x + y = 1' },
    ]);
  });

  it('does not split GFM table cells on pipes inside wikilinks, escapes, inline math, or code spans', () => {
    const md = [
      '| Source | Expression | Code | Notes |',
      '| --- | --- | --- | --- |',
      '| [[smith-2024|Smith 2024]] | $P(A|B)$ | `a|b` | A \\| B |',
      '| [[doe-2023#^p2|Doe, p. 2]] | Price $5 | ``x|y`` | End \\|',
    ].join('\n');
    const blocks = parseMarkdown(md);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].kind).toBe('table');
    if (blocks[0].kind === 'table') {
      expect(blocks[0].header).toHaveLength(4);
      expect(blocks[0].rows).toHaveLength(2);
      // Row 0
      expect(blocks[0].rows[0][0]).toEqual([{ kind: 'cite', target: 'smith-2024', label: 'Smith 2024' }]);
      expect(blocks[0].rows[0][1]).toEqual([{ kind: 'math_inline', tex: 'P(A|B)' }]);
      expect(blocks[0].rows[0][2]).toEqual([{ kind: 'code', text: 'a|b' }]);
      expect(blocks[0].rows[0][3]).toEqual([{ kind: 'text', text: 'A | B' }]);
      // Row 1 (unmatched $, multi-backtick code kept in one cell, trailing escaped pipe)
      expect(blocks[0].rows[1][0]).toEqual([{ kind: 'cite', target: 'doe-2023#^p2', label: 'Doe, p. 2' }]);
      expect(blocks[0].rows[1][1]).toEqual([{ kind: 'text', text: 'Price $5' }]);
      expect(blocks[0].rows[1][2].some((t) => t.kind === 'code' && t.text === 'x|y')).toBe(true);
      expect(blocks[0].rows[1][3]).toEqual([{ kind: 'text', text: 'End |' }]);
    }
  });

  it('splits currency cells with multiple dollar signs while keeping inline math pipes intact', () => {
    const md = [
      '| Item | Low | High |',
      '| --- | --- | --- |',
      '| Coffee | $5 | $10 |',
      '| Prob | $P(A|B)$ | ok |',
      '| Mixed | $5 | $P(A|B)$ |',
    ].join('\n');
    const blocks = parseMarkdown(md);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].kind).toBe('table');
    if (blocks[0].kind === 'table') {
      expect(blocks[0].header).toHaveLength(3);
      expect(blocks[0].rows).toHaveLength(3);
      expect(blocks[0].rows[0]).toEqual([
        [{ kind: 'text', text: 'Coffee' }],
        [{ kind: 'text', text: '$5' }],
        [{ kind: 'text', text: '$10' }],
      ]);
      expect(blocks[0].rows[1]).toEqual([
        [{ kind: 'text', text: 'Prob' }],
        [{ kind: 'math_inline', tex: 'P(A|B)' }],
        [{ kind: 'text', text: 'ok' }],
      ]);
      expect(blocks[0].rows[2]).toEqual([
        [{ kind: 'text', text: 'Mixed' }],
        [{ kind: 'text', text: '$5' }],
        [{ kind: 'math_inline', tex: 'P(A|B)' }],
      ]);
    }
  });

  it('preserves nested list hierarchy and ordered list numbering across sub-items and blank lines (U4-15)', () => {
    const md = [
      '1. Parent one',
      '   - Child A',
      '     1. Grandchild i',
      '     2. Grandchild ii',
      '   - Child B',
      '',
      '2. Parent two',
      '',
      '3. Parent three',
    ].join('\n');
    const blocks = parseMarkdown(md);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].kind).toBe('ol');
    if (blocks[0].kind === 'ol') {
      expect(blocks[0].start).toBe(1);
      expect(blocks[0].items).toHaveLength(3);
      expect(blocks[0].items[0].tokens).toEqual([{ kind: 'text', text: 'Parent one' }]);
      expect(blocks[0].items[0].children).toHaveLength(1);
      const childUl = blocks[0].items[0].children[0];
      expect(childUl.kind).toBe('ul');
      if (childUl.kind === 'ul') {
        expect(childUl.items).toHaveLength(2);
        expect(childUl.items[0].tokens).toEqual([{ kind: 'text', text: 'Child A' }]);
        expect(childUl.items[0].children).toHaveLength(1);
        const grandOl = childUl.items[0].children[0];
        expect(grandOl.kind).toBe('ol');
        if (grandOl.kind === 'ol') {
          expect(grandOl.start).toBe(1);
          expect(grandOl.items).toHaveLength(2);
          expect(grandOl.items[1].tokens).toEqual([{ kind: 'text', text: 'Grandchild ii' }]);
        }
        expect(childUl.items[1].tokens).toEqual([{ kind: 'text', text: 'Child B' }]);
      }
      expect(blocks[0].items[1].tokens).toEqual([{ kind: 'text', text: 'Parent two' }]);
      expect(blocks[0].items[2].tokens).toEqual([{ kind: 'text', text: 'Parent three' }]);
    }
  });

  it('preserves ordered list start number when resuming after an intervening block', () => {
    const md = [
      '1. First',
      '',
      'Intervening note.',
      '',
      '4. Fourth',
      '5. Fifth',
    ].join('\n');
    const blocks = parseMarkdown(md);
    expect(blocks.map((b) => b.kind)).toEqual(['ol', 'paragraph', 'ol']);
    if (blocks[0].kind === 'ol') expect(blocks[0].start).toBe(1);
    if (blocks[2].kind === 'ol') {
      expect(blocks[2].start).toBe(4);
      expect(blocks[2].items).toHaveLength(2);
    }
  });

  it('parses lists inside blockquotes, tilde fences, underscore emphasis, bold+italic, and wikilinks inside bold', () => {
    const md = [
      '> - Quoted item 1',
      '> - Quoted item 2',
      '',
      '~~~ts',
      'const y = 2;',
      '~~~',
      '',
      'See **[[smith-2024|Smith]]**, ***both***, __strong__, _em_, and keep snake_case_id intact.',
    ].join('\n');
    const blocks = parseMarkdown(md);
    expect(blocks.map((b) => b.kind)).toEqual(['quote', 'code', 'paragraph']);
    if (blocks[0].kind === 'quote') {
      expect(blocks[0].blocks).toHaveLength(1);
      expect(blocks[0].blocks?.[0].kind).toBe('ul');
    }
    if (blocks[1].kind === 'code') {
      expect(blocks[1].lang).toBe('ts');
      expect(blocks[1].text).toBe('const y = 2;');
    }
    if (blocks[2].kind === 'paragraph') {
      const boldCite = blocks[2].tokens.find((t) => t.kind === 'bold' && t.children?.some((c) => c.kind === 'cite'));
      expect(boldCite).toBeDefined();
      const both = blocks[2].tokens.find((t) => t.kind === 'bold' && t.children?.[0]?.kind === 'italic');
      expect(both).toBeDefined();
      expect(blocks[2].tokens.some((t) => t.kind === 'bold' && t.text === 'strong')).toBe(true);
      expect(blocks[2].tokens.some((t) => t.kind === 'italic' && t.text === 'em')).toBe(true);
      expect(blocks[2].tokens.some((t) => t.kind === 'text' && t.text.includes('snake_case_id'))).toBe(true);
    }
  });

  it('UI-MD-1: SafeMarkdownComponent tracks repeated figure targets by $index', async () => {
    expect(figureTargets(parseInline('[[map:sf-1]] [[map:sf-1]]'))).toEqual(['map:sf-1', 'map:sf-1']);
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const src = readFileSync(
      fileURLToPath(new URL('../shared/safe-markdown.component.ts', import.meta.url)),
      'utf-8',
    );
    expect(src).toContain('@for (target of figures(b.tokens); track $index)');
    expect(src).not.toContain('@for (target of figures(b.tokens); track target)');
  });

  it('parses LaTeX \\(...\\), inline $$...$$, single/multi-line \\[...\\] math, table pipes in \\(...\\), and unclosed streaming fences', () => {
    const inline = parseInline('Given \\( x^2 + y^2 = z^2 \\) and $$\\alpha + \\beta$$ with \\\\(not math).');
    expect(inline).toEqual([
      { kind: 'text', text: 'Given ' },
      { kind: 'math_inline', tex: 'x^2 + y^2 = z^2' },
      { kind: 'text', text: ' and ' },
      { kind: 'math_inline', tex: '\\alpha + \\beta' },
      { kind: 'text', text: ' with \\\\(not math).' },
    ]);

    const blocks = parseMarkdown([
      '\\[ E = mc^2 \\]',
      '',
      '\\[',
      '\\sum_{i=1}^{n} x_i',
      '\\]',
      '',
      '| Expr | Value |',
      '| --- | --- |',
      '| \\( P(A|B) \\) | $$a|b$$ |',
    ].join('\n'));
    expect(blocks[0]).toEqual({ kind: 'math_block', tex: 'E = mc^2' });
    expect(blocks[1]).toEqual({ kind: 'math_block', tex: '\\sum_{i=1}^{n} x_i' });
    expect(blocks[2].kind).toBe('table');
    if (blocks[2].kind === 'table') {
      expect(blocks[2].rows[0]).toEqual([
        [{ kind: 'math_inline', tex: 'P(A|B)' }],
        [{ kind: 'math_inline', tex: 'a|b' }],
      ]);
    }

    const streamingMermaid = parseMarkdown('```mermaid\ngraph TD\n  A --> B');
    expect(streamingMermaid).toEqual([{ kind: 'mermaid', text: 'graph TD\n  A --> B', unclosed: true }]);

    const closedMermaid = parseMarkdown('```mermaid\ngraph TD\n  A --> B\n```');
    expect(closedMermaid).toEqual([{ kind: 'mermaid', text: 'graph TD\n  A --> B' }]);

    const streamingMath = parseMarkdown('\\[\n\\int_0^1 x dx');
    expect(streamingMath).toEqual([{ kind: 'math_block', tex: '\\int_0^1 x dx', unclosed: true }]);

    // Multiple $$...$$ on a single line must parse as inline math tokens, not one broken math_block
    const multiInline = parseMarkdown('$$x = 1$$ and $$y = 2$$');
    expect(multiInline).toEqual([
      {
        kind: 'paragraph',
        tokens: [
          { kind: 'math_inline', tex: 'x = 1' },
          { kind: 'text', text: ' and ' },
          { kind: 'math_inline', tex: 'y = 2' },
        ],
      },
    ]);

    // Whitespace-only $$   $$ is preserved as plain text, not dropped
    const blankMath = parseMarkdown('$$   $$');
    expect(blankMath).toEqual([{ kind: 'paragraph', tokens: [{ kind: 'text', text: '$$   $$' }] }]);

    // preserveLineBreaks keeps Shift+Enter newlines in user chat bubbles while still parsing Markdown
    const multilineUser = parseMarkdown('Question 1: **a**\nQuestion 2: $x^2$', 0, { preserveLineBreaks: true });
    expect(multilineUser).toEqual([
      {
        kind: 'paragraph',
        tokens: [
          { kind: 'text', text: 'Question 1: ' },
          { kind: 'bold', text: 'a' },
          { kind: 'br' },
          { kind: 'text', text: 'Question 2: ' },
          { kind: 'math_inline', tex: 'x^2' },
        ],
      },
    ]);
  });
});

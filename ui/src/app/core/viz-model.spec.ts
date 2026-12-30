import '@angular/compiler';
import { Injector, runInInjectionContext, signal } from '@angular/core';
import { describe, expect, it, vi } from 'vitest';
import { ChatVizCardComponent } from '../shared/chat-viz-card.component';
import { VizViewComponent } from '../shared/viz-view.component';
import { ApiService } from './api.service';
import { CiteModalService } from './cite-modal.service';
import { EventsService } from './events.service';
import { baseAngularProviders } from './test-harness';
import { ThemeService } from './theme.service';
import { ToastService } from './toast.service';
import { boundsOf, chartScene, citationTarget, edgePath, fittingLabels, isRecordId, placeNodes, relationLabel, toPanels, type ChartModel, type VizPanel } from './viz-model';

const chart = (over: Record<string, unknown>) => toPanels({ kind: 'chart', ...over })[0].chart as ChartModel;

describe('chart geometry', () => {
  it('plots forest estimates from y, inside their own interval, when x is a study name', () => {
    const scene = chartScene(
      chart({
        chart_type: 'forest',
        series: [{ name: 'Recall', points: [
          { x: 'Smith 2024', y: 0.62, low: 0.35, high: 0.89 },
          { x: 'Doe 2023', y: 0.1, low: -0.2, high: 0.4 },
        ] }],
        annotations: [{ axis: 'y', value: 0, label: 'Null' }],
      }),
    );
    const [smith, doe] = scene.marks;
    for (const m of [smith, doe]) {
      expect(m.x).toBeGreaterThan(m.whisker!.x1);
      expect(m.x).toBeLessThan(m.whisker!.x2);
    }
    expect(smith.x).toBeGreaterThan(doe.x);
    expect(scene.guides[0].x1).toBeGreaterThan(doe.whisker!.x1);
    expect(scene.yTicks.map((t) => t.label)).toEqual(['Smith 2024', 'Doe 2023']);
  });

  it('keeps scatter values beyond ±1 apart instead of clamping them', () => {
    const scene = chartScene(chart({ chart_type: 'scatter', series: [{ points: [{ x: 2, y: 5 }, { x: 40, y: 50 }, { x: 80, y: 90 }] }] }));
    const xs = scene.marks.map((m) => m.x);
    const ys = scene.marks.map((m) => m.y);
    expect(new Set(xs).size).toBe(3);
    expect(ys[0]).toBeGreaterThan(ys[1]);
    expect(ys[1]).toBeGreaterThan(ys[2]);
  });

  it('draws negative bars below the zero line with visible height', () => {
    const scene = chartScene(chart({ chart_type: 'bar', series: [{ points: [{ x: 'a', y: 4 }, { x: 'b', y: -2 }] }] }));
    const [up, down] = scene.marks;
    expect(down.h).toBeCloseTo(up.h / 2, 0);
    expect(down.y).toBeCloseTo(up.y + up.h, 0);
  });

  it('draws every series, side by side or stacked', () => {
    const series = [{ name: 'A', points: [{ x: 'k', y: 1 }] }, { name: 'B', points: [{ x: 'k', y: 2 }] }];
    const [a, b] = chartScene(chart({ chart_type: 'grouped_bar', series })).marks;
    expect(b.x).toBeGreaterThanOrEqual(a.x + a.w);
    const [sa, sb] = chartScene(chart({ chart_type: 'stacked_bar', series })).marks;
    expect(sb.x).toBe(sa.x);
    expect(sb.y + sb.h).toBeCloseTo(sa.y, 0);
    expect(chartScene(chart({ chart_type: 'line', series: [
      { points: [{ x: 1, y: 1 }, { x: 2, y: 2 }] }, { points: [{ x: 1, y: 3 }, { x: 2, y: 1 }] },
    ] })).lines).toHaveLength(2);
  });

  it('spaces years by distance, not by position', () => {
    const scene = chartScene(chart({ chart_type: 'timeline', x_type: 'year', series: [{ points: [{ x: 2000, y: 1 }, { x: 2001, y: 1 }, { x: 2020, y: 1 }] }] }));
    const [a, b, c] = scene.marks.map((m) => m.x);
    expect((c - b) / (b - a)).toBeCloseTo(19, 0);
    expect(scene.xTicks.map((t) => t.label)).toEqual(['2000', '2001', '2020']);
  });

  it('labels the value axis with round numbers and marks zero between negative and positive values', () => {
    const labels = (points: unknown[]) => chartScene(chart({ chart_type: 'bar', series: [{ points }] })).yTicks.map((t) => t.label);
    expect(labels([{ x: 'a', y: 4 }, { x: 'b', y: -2 }])).toEqual(['-2', '0', '2', '4']);
    expect(labels([{ x: 'a', y: 0.0031 }])).toEqual(['0.000', '0.001', '0.002', '0.003', '0.004']);
    const scene = chartScene(chart({ chart_type: 'bar', series: [{ points: [{ x: 'a', y: 4 }, { x: 'b', y: -2 }] }] }));
    expect(scene.zero).toBeCloseTo(scene.marks[1].y, 0);
  });

  it('never produces NaN for empty or single-value charts', () => {
    for (const chart_type of ['bar', 'stacked_bar', 'line', 'area', 'scatter', 'timeline', 'forest', 'radar']) {
      for (const points of [[], [{ x: 3, y: 0 }], [{ x: 'only', y: 0 }], [{ x: 'missing', y: null }]]) {
        expect(JSON.stringify(chartScene(chart({ chart_type, series: [{ points }] })))).not.toMatch(/null,"y"|NaN|"(x|y|at)":null/);
      }
    }
  });

  it('UI2-10: ignores non-finite y_domain and non-finite numeric x values in toChart and xyScene', () => {
    const c1 = chart({
      chart_type: 'line',
      y_domain: ['bad', 10],
      series: [{ points: [{ x: 'A', y: 2 }, { x: 'B', y: 5 }] }],
    });
    expect(c1.yDomain).toBeUndefined();
    const s1 = chartScene(c1);
    expect(s1.marks.every((m) => Number.isFinite(m.x) && Number.isFinite(m.y))).toBe(true);

    const c2 = chart({
      chart_type: 'scatter',
      x_type: 'number',
      series: [{ points: [{ x: Number.NaN, y: 1 }, { x: 2, y: 3 }] }],
    });
    expect(typeof c2.series[0].points[0].x).toBe('string');
    const s2 = chartScene(c2);
    expect(s2.marks.every((m) => Number.isFinite(m.x) && Number.isFinite(m.y))).toBe(true);

    // Direct ChartModel with non-finite yDomain / x / y passed straight to chartScene()
    const directScene = chartScene({
      type: 'scatter',
      xType: 'number',
      yDomain: [Number.NaN, Number.POSITIVE_INFINITY],
      series: [{ name: 'S', points: [
        { id: '1', label: '1', x: Number.POSITIVE_INFINITY, y: 4 },
        { id: '2', label: '2', x: 1, y: 2 },
        { id: '3', label: '3', x: 2, y: Number.NaN },
      ] }],
    });
    expect(directScene.marks).toHaveLength(2);
    expect(directScene.marks.every((m) => Number.isFinite(m.x) && Number.isFinite(m.y))).toBe(true);
    expect(directScene.yTicks.every((t) => Number.isFinite(t.at))).toBe(true);

    // Direct line chart with non-finite y breaks segments and skips marks cleanly
    const directLine = chartScene({
      type: 'line',
      series: [{ name: 'L', points: [
        { id: 'a', label: 'a', x: 'Q1', y: 1 },
        { id: 'b', label: 'b', x: 'Q2', y: Number.NaN },
        { id: 'c', label: 'c', x: 'Q3', y: Number.POSITIVE_INFINITY },
        { id: 'd', label: 'd', x: 'Q4', y: 3 },
      ] }],
    });
    expect(directLine.marks.map((m) => m.point.id)).toEqual(['a', 'd']);
    expect(directLine.lines).toHaveLength(0);

    // Direct forest chart with non-finite y and non-finite low/high
    const directForest = chartScene({
      type: 'forest',
      series: [{ name: 'F', points: [
        { id: 'f1', label: 'Study 1', x: 'Study 1', y: 0.5, low: Number.NaN, high: 0.8 },
        { id: 'f2', label: 'Study 2', x: 'Study 2', y: Number.POSITIVE_INFINITY, low: 0.1, high: 0.9 },
        { id: 'f3', label: 'Study 3', x: 'Study 3', y: 0.2, low: 0.0, high: 0.4 },
      ] }],
    });
    expect(directForest.marks.map((m) => m.point.id)).toEqual(['f1', 'f3']);
    expect(directForest.marks[0].whisker).toBeUndefined();
    expect(directForest.marks[1].whisker).toBeDefined();
    expect(directForest.marks.every((m) => Number.isFinite(m.x) && Number.isFinite(m.y))).toBe(true);
    expect(directForest.xTicks.every((t) => Number.isFinite(t.at))).toBe(true);
  });

  it('breaks line and area segments across null y gaps and omits marks for null points', () => {
    const pts = [
      { x: 'Q1', y: 10 },
      { x: 'Q2', y: 20 },
      { x: 'Q3', y: null },
      { x: 'Q4', y: 30 },
      { x: 'Q5', y: 40 },
    ];
    const model = chart({ chart_type: 'line', series: [{ name: 'Metric', points: pts }] });
    expect(model.series[0].points[2].y).toBeNull();
    expect(model.series[0].points[2].detail?.value).toBeUndefined();

    const lineScene = chartScene(model);
    expect(lineScene.lines).toHaveLength(2);
    expect(lineScene.marks.map((m) => m.point.x)).toEqual(['Q1', 'Q2', 'Q4', 'Q5']);
    expect(lineScene.xTicks.map((t) => t.label)).toEqual(['Q1', 'Q2', 'Q3', 'Q4', 'Q5']);

    const areaScene = chartScene(chart({ chart_type: 'area', series: [{ name: 'Metric', points: pts }] }));
    expect(areaScene.lines).toHaveLength(2);
    expect(areaScene.lines.every((l) => l.fill !== null)).toBe(true);

    const barScene = chartScene(chart({ chart_type: 'bar', series: [{ points: [{ x: 'A', y: 5 }, { x: 'B', y: null }, { x: 'C', y: 8 }] }] }));
    expect(barScene.marks.map((m) => m.point.x)).toEqual(['A', 'C']);

    const scatterScene = chartScene(chart({ chart_type: 'scatter', series: [{ points: [{ x: 1, y: 10 }, { x: 2, y: null }, { x: 3, y: 20 }] }] }));
    expect(scatterScene.marks.map((m) => m.point.x)).toEqual([1, 3]);
  });

  it('excludes null rows from forest plots and their numeric domain', () => {
    const scene = chartScene(
      chart({
        chart_type: 'forest',
        series: [{
          name: 'Effect',
          points: [
            { x: 'Study A', y: 5.0, low: 4.5, high: 5.5 },
            { x: 'Study Missing', y: null },
            { x: 'Study B', y: 6.0, low: 5.5, high: 6.5 },
          ],
        }],
      }),
    );
    expect(scene.marks).toHaveLength(2);
    expect(scene.yTicks.map((t) => t.label)).toEqual(['Study A', 'Study B']);
    const tickNums = scene.xTicks.map((t) => Number(t.label));
    expect(Math.min(...tickNums)).toBeGreaterThan(3);
  });

  it('maps categorical x-axis annotations to the matching category x-coordinate', () => {
    const scene = chartScene(
      chart({
        chart_type: 'bar',
        series: [{ points: [{ x: 'Baseline', y: 2 }, { x: 'Phase 2', y: 5 }, { x: 'Follow-up', y: 4 }] }],
        annotations: [
          { axis: 'x', value: 'Phase 2', label: 'Intervention' },
          { axis: 'x', value: 'Unknown', label: 'Ignored' },
          { axis: 'y', value: 'Not a number', label: 'Ignored y' },
        ],
      }),
    );
    expect(scene.guides).toHaveLength(1);
    expect(scene.guides[0].label).toBe('Intervention');
    expect(scene.guides[0].x1).toBe(scene.guides[0].x2);
    expect(scene.guides[0].x1).toBeCloseTo(scene.xTicks[1].at, 1);
  });
});

describe('layout panels', () => {
  it('keeps all dashboard panels with their kinds', () => {
    const panels = toPanels({ kind: 'dashboard', panels: [
      { kind: 'graph', title: 'G', nodes: [{ id: 'a' }], edges: [] },
      { kind: 'matrix', title: 'M', span: 2, rows: [{ id: 'r' }], cols: [{ id: 'c' }], cells: [] },
      { kind: 'chart', title: 'C', series: [] },
    ] });
    expect(panels.map((p) => p.title)).toEqual(['G', 'M', 'C']);
    expect([!!panels[0].graph, !!panels[1].matrix, !!panels[2].chart, panels[1].wide]).toEqual([true, true, true, true]);
  });

  it('draws hierarchies as connected trees without arrowheads', () => {
    const g = toPanels({ kind: 'hierarchy', orientation: 'horizontal',
      nodes: [{ id: 'root', x: 0.1, y: 0.5 }, { id: 'leaf', parent: 'root', x: 0.9, y: 0.5 }],
      edges: [{ source: 'root', target: 'leaf' }] })[0].graph!;
    expect(g.edges[0]).toMatchObject({ curve: 'tree', directed: false });
    expect(g.nodes.every((n) => n.boxed)).toBe(true);
  });

  it('builds flow bands from the computed offsets', () => {
    const f = toPanels({ kind: 'flow',
      nodes: [{ id: 'a', x: 0.1, y0: 0, y1: 1 }, { id: 'b', x: 0.9, y0: 0.25, y1: 0.75 }],
      links: [{ source: 'a', target: 'b', value: 12, sy0: 0, sy1: 0.5, ty0: 0.25, ty1: 0.75 }] })[0].flow!;
    expect(f.bands).toHaveLength(1);
    expect(f.bands[0].detail.value).toBe('12');
    expect(f.bands[0].path).toMatch(/^M97 0 C/);
  });

  it('keeps matrix values, citations and empty cells apart', () => {
    const m = toPanels({ kind: 'matrix', scale: 'diverging', rows: [{ id: 'r1' }, { id: 'r2' }], cols: [{ id: 'c' }],
      cells: [{ row: 'r1', col: 'c', value: -3, display: 'low', citations: ['fn-1'] }] })[0].matrix!;
    expect(m.cells[0][0]).toMatchObject({ value: -3, text: 'low', color: '#DC2626' });
    expect(m.cells[0][0]!.detail.citations).toEqual(['fn-1']);
    expect(m.cells[1][0]).toBeNull();
  });

  it('preserves null matrix cells as unfilled without distorting numeric normalization', () => {
    const m = toPanels({
      kind: 'matrix',
      scale: 'sequential',
      rows: [{ id: 'r1' }, { id: 'r2' }, { id: 'r3' }],
      cols: [{ id: 'c1' }],
      cells: [
        { row: 'r1', col: 'c1', value: 0.8 },
        { row: 'r2', col: 'c1', value: 1.0 },
        { row: 'r3', col: 'c1', value: null, display: 'N/A', citations: ['fn-2'] },
      ],
    })[0].matrix!;
    expect(m.cells[0][0]).toMatchObject({ value: 0.8, opacity: 0.08 });
    expect(m.cells[1][0]).toMatchObject({ value: 1.0, opacity: 0.6 });
    expect(m.cells[2][0]).toMatchObject({ value: null, text: 'N/A', opacity: 0 });
    expect(m.cells[2][0]!.detail.citations).toEqual(['fn-2']);
  });

  it('marks inferred edges as dashed and hides them on request', () => {
    const layout = { kind: 'graph', nodes: [{ id: 'a' }, { id: 'b' }], edges: [{ source: 'a', target: 'b', inferred: true }] };
    expect(toPanels(layout)[0].graph!.edges[0].line).toBe('dashed');
    expect(toPanels({ ...layout, options: { show_inferred: false } })[0].graph!.edges).toHaveLength(0);
  });

  it('ignores colours that are not plain hex', () => {
    const [n] = placeNodes(toPanels({ kind: 'graph', nodes: [{ id: 'a', color: 'url(https://evil.example)' }] })[0].graph!.nodes);
    expect(n.fill).toMatch(/^#/);
  });
});

describe('graph geometry', () => {
  it('spreads boxes until none overlap', () => {
    const placed = placeNodes(Array.from({ length: 6 }, (_, i) => ({ id: `n${i}`, label: 'A fairly long node label', boxed: true, x: 0.1 + i * 0.05, y: 0.5 })));
    for (let i = 1; i < placed.length; i++) expect(placed[i].cx - placed[i - 1].cx).toBeGreaterThan(placed[i].hw + placed[i - 1].hw);
  });

  it('ends arrows at the border of the target and separates opposite edges', () => {
    const [a, b] = placeNodes([{ id: 'a', x: 0, y: 0.5 }, { id: 'b', x: 1, y: 0.5, boxed: true }]);
    const ab = edgePath({ source: 'a', target: 'b', directed: true }, a, b, 0, 1, false);
    const tipX = Number(ab.arrows[0].split(',')[0]);
    expect(tipX).toBeLessThan(b.cx - b.hw);
    expect(tipX).toBeGreaterThan(b.cx - b.hw - 5);
    const first = edgePath({ source: 'a', target: 'b' }, a, b, 0, 2, false);
    const second = edgePath({ source: 'b', target: 'a' }, b, a, 1, 2, false);
    expect(first.ly).not.toBe(second.ly);
    expect(first.arrows).toHaveLength(0);
  });

  it('leads a line around the cards between two nodes of one column', () => {
    const [a, b] = placeNodes([{ id: 'a', x: 0.5, y: 0, boxed: true }, { id: 'b', x: 0.5, y: 1, boxed: true }]);
    const e = edgePath({ source: 'a', target: 'b', curve: 'around' }, a, b, 0, 1, false);
    expect(e.lx).toBeGreaterThan(a.cx + a.hw);
    expect(e.path).toContain('C');
  });

  it('bounds include every node and stay finite when empty', () => {
    const placed = placeNodes([{ id: 'a', x: 0, y: 0 }, { id: 'b', x: 1, y: 1 }]);
    const box = boundsOf(placed, 10);
    for (const n of placed) {
      expect(n.cx).toBeGreaterThan(box.x);
      expect(n.cx).toBeLessThan(box.x + box.w);
    }
    expect(boundsOf([], 10).w).toBeGreaterThan(0);
  });
});

describe('graph labels', () => {
  it('drops only labels that would overlap an earlier one', () => {
    const nodes = placeNodes([{ id: 'a', label: 'Alpha', x: 0, y: 0 }, { id: 'b', label: 'Beta', x: 0.05, y: 0 }, { id: 'c', label: 'Gamma', x: 1, y: 1 }]);
    expect([...fittingLabels(nodes, 1)]).toEqual(['a', 'b', 'c']);
    expect([...fittingLabels(nodes, 4)]).toEqual(['a', 'c']);
  });
});

describe('relation wording', () => {
  it('reads supports from the claim to its evidence and contests without direction', () => {
    expect([relationLabel('supports'), relationLabel('supports', true)]).toEqual(['supported by', 'supports']);
    expect(relationLabel('contests')).toBe(relationLabel('contests', true));
  });
});

describe('citations', () => {
  it('maps page, table, note, and collection citations to resolvable targets', () => {
    expect(citationTarget('smith-2024, p. 3')).toBe('smith-2024#p3');
    expect(citationTarget('smith-2024, PDF p. 3')).toBe('smith-2024#p3');
    expect(citationTarget('src-038be922d2, Section 2')).toBe('src-038be922d2');
    expect(citationTarget('smith-2024, pp. 5-7')).toBe('smith-2024#p5');
    expect(citationTarget('smith-2024, tab-2')).toBe('smith-2024');
    expect(citationTarget('fn-7c2a91b0')).toBe('fn-7c2a91b0');
    expect(citationTarget('fn-7c2a91b0, p. 3')).toBe('fn-7c2a91b0');
    expect(citationTarget('q-a1b2c3d4, p. 5')).toBe('q-a1b2c3d4');
    expect(citationTarget('FN-7C2A91B0, Table 2')).toBe('FN-7C2A91B0');
    expect(citationTarget('smith-2024#p4')).toBe('smith-2024#p4');
    expect(citationTarget('note:sleep-ideas')).toBe('notes/sleep-ideas');
    expect(citationTarget('note:sleep-ideas#heading')).toBe('notes/sleep-ideas#heading');
    expect(citationTarget('col:col-123')).toBe('col:col-123');
  });

  it('recognises record, source, note, collection, review, and viz ids', () => {
    expect(isRecordId('sf-12ab34cd')).toBe(true);
    expect(isRecordId('src-038be922d2')).toBe(true);
    expect(isRecordId('src-domain')).toBe(false);
    expect(isRecordId('note:sleep-ideas')).toBe(true);
    expect(isRecordId('notes/sleep-ideas')).toBe(true);
    expect(isRecordId('col:sleep')).toBe(true);
    expect(isRecordId('viz:sleep-mech')).toBe(true);
    expect(isRecordId('iv-sleep')).toBe(false);
  });

  it('propagates citation_labels onto single panels and merges root + panel labels on dashboards', () => {
    const single = toPanels({
      kind: 'graph',
      nodes: [{ id: 'a', citations: ['fn-1', 'src-1, p. 3, Results comparison'] }],
      edges: [],
      citation_labels: {
        'fn-1': 'Asai et al. (2024), p. 3 (finding)',
        'src-1, p. 3, Results comparison': 'Asai et al. (2024), p. 3, Results comparison',
        bad: 123,
      },
    });
    expect(single[0].citationLabels).toEqual({
      'fn-1': 'Asai et al. (2024), p. 3 (finding)',
      'src-1, p. 3, Results comparison': 'Asai et al. (2024), p. 3, Results comparison',
    });

    expect(toPanels({ kind: 'graph', nodes: [{ id: 'a' }], edges: [] })[0].citationLabels).toBeUndefined();

    const dash = toPanels({
      kind: 'dashboard',
      citation_labels: {
        'fn-1': 'Root Label 1',
        'fn-2': 'Root Label 2',
      },
      panels: [
        { kind: 'graph', title: 'G', nodes: [{ id: 'a', citations: ['fn-1'] }], edges: [] },
        {
          kind: 'chart',
          title: 'C',
          series: [],
          citation_labels: {
            'fn-2': 'Panel Override 2',
            'q-9': 'Smith 2024, p. 5',
          },
        },
      ],
    });
    expect(dash[0].citationLabels).toEqual({ 'fn-1': 'Root Label 1', 'fn-2': 'Root Label 2' });
    expect(dash[1].citationLabels).toEqual({
      'fn-1': 'Root Label 1',
      'fn-2': 'Panel Override 2',
      'q-9': 'Smith 2024, p. 5',
    });
  });

  it('resolves human-readable citation labels and hover titles in VizViewComponent while preserving raw fallback', () => {
    const panelsSig = signal<VizPanel[]>(
      toPanels({
        kind: 'dashboard',
        citation_labels: {
          'fn-723c2b2c': 'Asai et al. (2024), p. 9 (finding)',
          'src-593211286c, p. 3, Results comparison': 'Asai et al. (2024), p. 3, Results comparison',
          'already-human': 'already-human',
        },
        panels: [
          { kind: 'graph', title: 'P1', nodes: [{ id: 'a', citations: ['fn-723c2b2c'] }], edges: [] },
          {
            kind: 'chart',
            title: 'P2',
            series: [],
            citation_labels: { 'q-a1b2c3d4': 'Smith 2024, p. 5' },
          },
        ],
      }),
    );

    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(),
        { provide: CiteModalService, useValue: { openTarget: vi.fn() } },
        { provide: ThemeService, useValue: { mode: signal('light') } },
      ],
    });
    const view = runInInjectionContext(injector, () => new VizViewComponent());
    Object.defineProperty(view, 'panels', { value: panelsSig });

    expect(view.citationLabel('fn-723c2b2c')).toBe('Asai et al. (2024), p. 9 (finding)');
    expect(view.citationTitle('fn-723c2b2c')).toBe('fn-723c2b2c');

    expect(view.citationLabel('src-593211286c, p. 3, Results comparison')).toBe(
      'Asai et al. (2024), p. 3, Results comparison',
    );
    expect(view.citationTitle('src-593211286c, p. 3, Results comparison')).toBe(
      'src-593211286c, p. 3, Results comparison',
    );
    expect(citationTarget('src-593211286c, p. 3, Results comparison')).toBe('src-593211286c#p3');

    expect(view.citationLabel('q-a1b2c3d4')).toBe('Smith 2024, p. 5');
    expect(view.citationTitle('q-a1b2c3d4')).toBe('q-a1b2c3d4');

    expect(view.citationLabel('unknown-ref')).toBe('unknown-ref');
    expect(view.citationTitle('unknown-ref')).toBe('');

    expect(view.citationLabel('already-human')).toBe('already-human');
    expect(view.citationTitle('already-human')).toBe('');
  });

  it('toggles full screen in VizViewComponent, locks/restores body scroll, and cleans up on destroy', () => {
    const origDoc = (globalThis as Record<string, unknown>)['document'];
    const mockBodyStyle = { overflow: 'auto' };
    (globalThis as Record<string, unknown>)['document'] = { body: { style: mockBodyStyle } };
    try {
      const panelsSig = signal<VizPanel[]>(
        toPanels({ kind: 'graph', title: 'Citation Network', nodes: [{ id: 'a' }], edges: [] }),
      );
      const injector = Injector.create({
        providers: [
          ...baseAngularProviders(),
          { provide: CiteModalService, useValue: { openTarget: vi.fn() } },
          { provide: ThemeService, useValue: { mode: signal('light') } },
        ],
      });
      const view = runInInjectionContext(injector, () => new VizViewComponent());
      Object.defineProperty(view, 'panels', { value: panelsSig });

      expect(view.fullscreen()).toBe(false);
      view.openFullscreen();
      expect(view.fullscreen()).toBe(true);
      expect(mockBodyStyle.overflow).toBe('hidden');

      view.closeFullscreen();
      expect(view.fullscreen()).toBe(false);
      expect(mockBodyStyle.overflow).toBe('auto');

      // ngOnDestroy restores scroll if destroyed while fullscreen is open
      view.openFullscreen();
      expect(mockBodyStyle.overflow).toBe('hidden');
      view.ngOnDestroy();
      expect(mockBodyStyle.overflow).toBe('auto');
    } finally {
      (globalThis as Record<string, unknown>)['document'] = origDoc;
    }
  });

  it('opens VizView fullscreen from ChatVizCardComponent header both when expanded and when collapsed', () => {
    const panels = toPanels({ kind: 'graph', title: 'Cohort Map', nodes: [{ id: 'a' }], edges: [] });
    const openSpy = vi.fn();
    const viewSig = signal<Partial<VizViewComponent> | undefined>({ openFullscreen: openSpy });
    const apiMock = { client: { GET: vi.fn(), POST: vi.fn() } };
    const eventsMock = { revision: signal(0), lastTables: signal<string[]>([]) };
    const toastMock = { show: vi.fn(), copy: vi.fn() };
    const citeMock = { openVizRecord: vi.fn() };

    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(),
        { provide: ApiService, useValue: apiMock },
        { provide: EventsService, useValue: eventsMock },
        { provide: ToastService, useValue: toastMock },
        { provide: CiteModalService, useValue: citeMock },
      ],
    });

    const card = runInInjectionContext(injector, () => new ChatVizCardComponent());
    Object.defineProperty(card, 'event', { value: signal({ slug: 'cohort-map', action: 'created' as const }) });
    Object.defineProperty(card, 'vizView', { value: viewSig });

    // Disabled while loading or on error
    expect(card.canOpenFullscreen()).toBe(false);
    card.openFullscreen();
    expect(openSpy).not.toHaveBeenCalled();

    // Enabled when panels are loaded
    card.panels.set(panels);
    expect(card.canOpenFullscreen()).toBe(true);
    card.openFullscreen();
    expect(openSpy).toHaveBeenCalledTimes(1);

    // Clicking Full screen while collapsed expands the card and defers opening until VizView mounts
    card.expanded.set(false);
    viewSig.set(undefined);
    card.openFullscreen();
    expect(card.expanded()).toBe(true);
    expect(openSpy).toHaveBeenCalledTimes(1);

    // Error hides header Full screen control
    card.error.set('Failed to load');
    expect(card.canOpenFullscreen()).toBe(false);
  });

  it('routes grading viz evidence chips through openVizRecord so dossier src- refs open directly instead of /api/references/resolve', () => {
    const cite = new CiteModalService();
    const panelsSig = signal<VizPanel[]>(
      toPanels({
        kind: 'graph',
        nodes: [{ id: 'n1', label: 'Claim', citations: ['src-038be922d2', 'src-038be922d2, Section 2', 'src-038be922d2, PDF p. 3', 'fn-7c2a91b0'] }],
        edges: [],
      }),
    );
    const gradingSig = signal(true);
    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(),
        { provide: CiteModalService, useValue: cite },
        { provide: ThemeService, useValue: { mode: signal('light') } },
      ],
    });
    const view = runInInjectionContext(injector, () => new VizViewComponent());
    Object.defineProperty(view, 'panels', { value: panelsSig });
    Object.defineProperty(view, 'grading', { value: gradingSig });

    view.openCitation('src-038be922d2');
    expect(cite.state()).toEqual({ kind: 'source', sourceRef: 'src-038be922d2', page: undefined, quote: undefined, blockId: undefined });

    view.openCitation('src-038be922d2, Section 2');
    expect(cite.state()).toEqual({ kind: 'source', sourceRef: 'src-038be922d2', page: undefined, quote: undefined, blockId: undefined });

    view.openCitation('src-038be922d2, PDF p. 3');
    expect(cite.state()).toEqual({ kind: 'source', sourceRef: 'src-038be922d2', page: 3, quote: undefined, blockId: undefined });

    view.openCitation('fn-7c2a91b0');
    expect(cite.state()).toEqual({ kind: 'item', itemId: 'fn-7c2a91b0' });

    gradingSig.set(false);
    view.openCitation('src-038be922d2');
    expect(cite.state()).toEqual({ kind: 'resolve', target: 'src-038be922d2' });
  });
});

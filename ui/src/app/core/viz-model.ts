/**
 * Turns computed visualization layouts (`litkit/viz_engine.py`) into drawable panels and plain SVG geometry.
 * Pure functions only: the drawing rules follow `litkit/viz_export.py`, so screen and SVG export agree.
 *
 * Re-exports split modules (`viz-types`, `viz-graph-layout`, `viz-chart-layout`) for clean backward compatibility.
 */
import { toChart, toMatrix } from './viz-chart-layout';
import { toFlow, toGraph } from './viz-graph-layout';
import { type VizPanel, type VizRec, vizList, vizStr } from './viz-types';

export * from './viz-types';
export * from './viz-graph-layout';
export * from './viz-chart-layout';

function stringRecord(v: unknown): Record<string, string> | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [k, val] of Object.entries(v as VizRec)) {
    if (typeof val === 'string' && val.trim()) {
      out[k] = val;
      count++;
    }
  }
  return count > 0 ? out : undefined;
}

export function toPanels(layout: VizRec): VizPanel[] {
  const rootLabels = stringRecord(layout['citation_labels']);
  if (layout['kind'] === 'dashboard') {
    return vizList(layout['panels']).flatMap((p) =>
      toPanels(p).map((panel) => {
        if (!rootLabels) return panel;
        return {
          ...panel,
          citationLabels: panel.citationLabels ? { ...rootLabels, ...panel.citationLabels } : { ...rootLabels },
        };
      }),
    );
  }
  const panel: VizPanel = {
    title: vizStr(layout['title']),
    subtitle: vizStr(layout['subtitle']),
    description: vizStr(layout['description']),
    wide: layout['span'] === 2,
    ...(rootLabels ? { citationLabels: rootLabels } : {}),
  };
  switch (vizStr(layout['kind']) || 'graph') {
    case 'chart':
      return [{ ...panel, chart: toChart(layout) }];
    case 'matrix':
      return [{ ...panel, matrix: toMatrix(layout) }];
    case 'flow':
      return [{ ...panel, flow: toFlow(layout) }];
    default:
      return [{ ...panel, graph: toGraph(layout) }];
  }
}

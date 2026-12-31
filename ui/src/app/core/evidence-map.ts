/** Turns `GET /api/knowledge/map` into a drawable graph. Arrows run from evidence to what rests on it. */
import { type CustomClaimType, checkStateGlyph, isSynthesizedItem, kindLabel } from './ui-utils';
import { type GraphEdge, type GraphNode, type VizPanel, relationLabel } from './viz-model';

export interface MapNode {
  id: string;
  kind: string;
  text: string;
  x: number;
  y: number;
  /** Neighbours that are not on the map. */
  more: number;
  slug?: string;
  year?: number | null;
  owner?: string;
  check_state?: string;
  retracted?: boolean;
  quote_ids?: string[];
  model_type?: string;
  claim_type?: string;
  synthesized?: boolean;
  /** Why a claim is marked ⚠. */
  objections?: string[];
  /** Retracted or rejected items this one still rests on. */
  weak?: string[];
}

export interface EvidenceMap {
  root: string;
  nodes: MapNode[];
  edges: { source: string; target: string; rel: string }[];
  hidden: number;
  support: { loses: { id: string; statement: string }[]; keeps: { id: string; statement: string }[] };
}

export interface MapView {
  hiddenKinds: ReadonlySet<string>;
  checked: 'all' | 'checked' | 'open';
  disagreements: boolean;
  fromYear: number | null;
  /** Colour claims by whether they would lose their support without the starting point. */
  loss: boolean;
}

export const MAP_KINDS: Record<string, { label: string; color: string }> = {
  paper: { label: 'Source', color: '#64748B' },
  finding: { label: 'Finding', color: '#0D9488' },
  cited: { label: 'Cited claim', color: '#2563EB' },
  synthesized: { label: 'Synthesis', color: '#3346D3' },
  model: { label: 'Explanation/process', color: '#7C3AED' },
  question: { label: 'Question', color: '#D97706' },
};
export const LOSES = '#DC2626';
export const KEEPS = '#059669';
const FADED = '#94A3B8';
const CUSTOM_TYPE_PALETTE: readonly string[] = [
  '#0E7490',
  '#4F46E5',
  '#B45309',
  '#BE185D',
  '#15803D',
  '#7E22CE',
  '#C2410C',
  '#0F766E',
];

export function customClaimTypeColor(slug: string): string {
  const clean = (slug || '').trim().toLowerCase();
  if (!clean) return FADED;
  let hash = 0;
  for (let i = 0; i < clean.length; i++) {
    hash = ((hash << 5) - hash + clean.charCodeAt(i)) | 0;
  }
  return CUSTOM_TYPE_PALETTE[Math.abs(hash) % CUSTOM_TYPE_PALETTE.length];
}

export function mapPanel(data: EvidenceMap, view: MapView, customTypes?: ReadonlyArray<CustomClaimType>): VizPanel {
  const loses = new Set(data.support.loses.map((c) => c.id));
  const keeps = new Set(data.support.keeps.map((c) => c.id));
  const shown = data.nodes.filter((n) => n.id === data.root || matches(n, view));
  const ids = new Set(shown.map((n) => n.id));

  const nodes = shown.map((n): GraphNode => {
    const known = MAP_KINDS[n.kind] ?? { label: n.kind, color: FADED };
    const rawCt = (n.claim_type ?? '').trim().toLowerCase();
    const isSynth = Boolean(n.synthesized) || isSynthesizedItem(n as unknown as Record<string, unknown>);
    const kind = rawCt
      ? { label: capital(kindLabel({ ...n, claim_type: rawCt, synthesized: isSynth }, customTypes)), color: customClaimTypeColor(rawCt) }
      : n.model_type || (isSynth && n.kind !== 'synthesized')
        ? { ...known, label: capital(kindLabel({ ...n, synthesized: isSynth }, customTypes)) }
        : known;
    const mark = checkStateGlyph(n.check_state, '');
    const state = n.retracted ? 'retracted' : n.weak?.length ? `${mark} support withdrawn` : `${mark} ${kind.label}`.trim();
    const lossColor = loses.has(n.id) ? LOSES : keeps.has(n.id) ? KEEPS : FADED;
    return {
      id: n.id,
      label: n.kind === 'paper' ? (n.slug ?? n.text) : n.text,
      subtitle: [state, n.kind === 'paper' && n.year ? String(n.year) : '', n.more ? `+${n.more}` : ''].filter(Boolean).join(' · '),
      x: n.x,
      y: n.y,
      boxed: true,
      color: view.loss ? lossColor : n.retracted ? FADED : kind.color,
      container: n.id === data.root ? 'start' : undefined,
      detail: {
        id: n.id,
        label: n.kind === 'paper' ? (n.slug ?? n.text) : `${mark} ${kind.label}`.trim(),
        group: [n.retracted ? 'retracted' : '', n.year ? String(n.year) : ''].filter(Boolean).join(' · ') || undefined,
        summary: [
          n.text,
          n.weak?.length ? `Still rests on retracted or rejected: ${n.weak.join(', ')}.` : '',
          n.objections?.length ? `Objections: ${n.objections.join('; ')}.` : '',
        ].filter(Boolean).join(' — '),
        citations: n.quote_ids ?? [],
      },
    };
  });

  const edges = data.edges
    .filter((e) => ids.has(e.source) && ids.has(e.target) && (view.disagreements || e.rel !== 'contests'))
    .map((e): GraphEdge => {
      const words = e.rel === 'source' ? 'is the source of' : e.rel === 'supports' ? relationLabel(e.rel, true) : relationLabel(e.rel);
      const contests = e.rel === 'contests';
      return {
        source: e.source,
        target: e.target,
        label: e.rel === 'about' ? words : undefined,
        directed: e.rel !== 'contests' && e.rel !== 'about',
        line: contests ? 'dashed' : undefined,
        curve: contests ? 'around' : undefined,
        color: contests ? LOSES : undefined,
        detail: { id: `${e.source} → ${e.target}`, label: words, citations: [e.source, e.target].filter((id) => !isPaper(data, id)) },
      };
    });

  return { title: '', subtitle: '', description: '', wide: true, graph: { nodes, edges, containers: [{ id: 'start', label: 'Start' }], vertical: false } };
}

const capital = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

function isPaper(data: EvidenceMap, id: string): boolean {
  return data.nodes.some((n) => n.id === id && n.kind === 'paper');
}

function matches(n: MapNode, view: MapView): boolean {
  const ct = (n.claim_type ?? '').trim().toLowerCase();
  const kindKey = ct ? `custom:${ct}` : n.kind;
  if (view.hiddenKinds.has(kindKey)) return false;
  if (view.fromYear && n.year && n.year < view.fromYear) return false;
  if (n.kind === 'paper' || view.checked === 'all') return true;
  return (n.check_state === 'checked' && !n.retracted) === (view.checked === 'checked');
}

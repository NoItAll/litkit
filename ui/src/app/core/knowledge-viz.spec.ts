import '@angular/compiler';
import { describe, expect, it } from 'vitest';
import {
  deduplicateOpenQuestions,
  isUngroundedHumanItem,
  matchesSearchTokens,
  nextUniqueSlug,
  sortClaims,
} from '../features/knowledge/knowledge.component';
import { adaptDarkColor, isDarkTheme } from '../shared/chart-canvas.component';
import { IMPACT_COLORS } from '../shared/evidence-map.component';
import { effectiveCircleRadius, sameGraphNodeIds } from '../shared/graph-canvas.component';
import { layoutPaperMapPoints } from '../shared/paper-map-canvas.component';
import { findDetailInPanels } from '../shared/viz-view.component';
import { toPanels } from './viz-model';

describe('Knowledge & visualization helpers', () => {
  it('matches multi-word search tokens regardless of word order (U5-13)', () => {
    const text = 'A 90-minute afternoon nap improves episodic recall in healthy adults.';
    expect(matchesSearchTokens(text, 'nap recall 90-minute')).toBe(true);
    expect(matchesSearchTokens(text, 'nap missing')).toBe(false);
    expect(matchesSearchTokens(text, '   ')).toBe(true);
  });

  it('sorts claims by statement, check state, source, and updated timestamp (U5-13)', () => {
    const items = [
      { id: 'fn-1', kind: 'finding', statement: 'Beta', owner: 'agent', effective_check_state: 'checked', source_id: 's2', updated_at: '2026-01-01T00:00:00Z' },
      { id: 'fn-2', kind: 'finding', statement: 'Alpha', owner: 'human', effective_check_state: 'objection', source_id: 's1', updated_at: '2026-01-03T00:00:00Z' },
      { id: 'sf-3', kind: 'synthesized', statement: 'Gamma', owner: 'human', effective_check_state: 'unchecked', source_id: '', updated_at: '2026-01-02T00:00:00Z' },
    ];
    const slugOf = (id: string) => (id === 's1' ? 'alpha-2024' : id === 's2' ? 'zulu-2024' : '');
    expect(sortClaims(items, 'statement', 'asc', slugOf).map((x) => x['id'])).toEqual(['fn-2', 'fn-1', 'sf-3']);
    expect(sortClaims(items, 'check', 'asc', slugOf).map((x) => x['id'])).toEqual(['fn-2', 'sf-3', 'fn-1']);
    expect(sortClaims(items, 'source', 'desc', slugOf).map((x) => x['id'])).toEqual(['fn-1', 'fn-2', 'sf-3']);
    expect(sortClaims(items, 'updated', 'desc', slugOf).map((x) => x['id'])).toEqual(['fn-2', 'sf-3', 'fn-1']);
  });

  it('flags human non-question claims with neither quotes nor supporting claims as ungrounded (U8-23 / U5-28 / U5-29)', () => {
    expect(isUngroundedHumanItem({ owner: 'human', kind: 'synthesized', retracted: false, quote_ids: [], relations: [] })).toBe(true);
    expect(isUngroundedHumanItem({ owner: 'human', kind: 'synthesized', retracted: false, quote_ids: ['q-1'], relations: [] })).toBe(false);
    expect(isUngroundedHumanItem({
      owner: 'human', kind: 'synthesized', retracted: false, quote_ids: [],
      relations: [{ rel: 'supports', dst_item_id: 'fn-1' }],
    })).toBe(false);
    expect(isUngroundedHumanItem({ owner: 'human', kind: 'question', retracted: false, quote_ids: [], relations: [] })).toBe(false);
    expect(isUngroundedHumanItem({ owner: 'agent', kind: 'synthesized', retracted: false, quote_ids: [], relations: [] })).toBe(false);
    expect(isUngroundedHumanItem({ owner: 'human', kind: 'synthesized', retracted: true, quote_ids: [], relations: [] })).toBe(false);
  });

  it('deduplicates Open Questions so each RQ appears once with unanswered flag and no raw ID prefix (U8-19)', () => {
    const raw = [
      { id: 'rq-0b67d758', type: 'yours', owner: 'human', text: 'Does sleep consolidate memory?' },
      { id: 'rq-11111111', type: 'yours', owner: 'human', text: 'Answered question?' },
      { id: 'oq-gap-0b67d758', type: 'unanswered_rq', owner: 'human', text: 'No answering synthesis/finding yet for `rq-0b67d758`: Does sleep consolidate memory?' },
      { id: 'oq-gap-orphan', type: 'unanswered_rq', owner: 'agent', text: 'No answering synthesis/finding yet for `rq-99999999`: Orphan question?' },
      { id: 'oq-fw-1', type: 'future_work', owner: 'agent', text: 'Test long-term follow-up.' },
    ];
    const deduped = deduplicateOpenQuestions(raw);
    expect(deduped).toHaveLength(4);
    expect(deduped[0]).toMatchObject({ id: 'rq-0b67d758', type: 'yours', unanswered: true, text: 'Does sleep consolidate memory?' });
    expect(deduped[1]).toMatchObject({ id: 'rq-11111111', type: 'yours' });
    expect(deduped[1]['unanswered']).toBeUndefined();
    expect(deduped[2]).toMatchObject({ id: 'oq-gap-orphan', text: 'Orphan question?', unanswered: true });
    expect(deduped[3]).toMatchObject({ id: 'oq-fw-1', type: 'future_work' });
  });

  it('generates non-colliding slugs for Save as new paper maps (U5-1)', () => {
    const existing = new Set(['sleep-map', 'sleep-map-2']);
    expect(nextUniqueSlug('sleep-map', existing)).toBe('sleep-map-3');
    expect(nextUniqueSlug('fresh-map', existing)).toBe('fresh-map');
  });

  it('separates origin/unmatched papers and auto-scales positioned points on paper maps (U5-22)', () => {
    const layout = layoutPaperMapPoints([
      { id: 's1', label: 'smith-2024', x: 0.1, y: 0.05 },
      { id: 's2', label: 'doe-2023', x: 0.1, y: 0.05 },
      { id: 's3', label: 'unmatched-2022', x: 0, y: 0 },
    ]);
    expect(layout.unmatched.map((u) => u.id)).toEqual(['s3']);
    expect(layout.positioned).toHaveLength(2);
    expect(layout.scaleX).toBeLessThan(0.2);
    // Identical positioned papers are fanned apart so they don't overlap on the exact same pixel.
    expect(layout.positioned[0].cx !== layout.positioned[1].cx || layout.positioned[0].cy !== layout.positioned[1].cy).toBe(true);
  });

  it('enforces minimum readable circle radius and preserves graph state when node IDs match (U5-6 / U5-18)', () => {
    expect(effectiveCircleRadius(12, 1)).toBe(12);
    expect(effectiveCircleRadius(12, 4)).toBe(26);
    expect(sameGraphNodeIds([{ id: 'a' }, { id: 'b' }], [{ id: 'b' }, { id: 'a' }])).toBe(true);
    expect(sameGraphNodeIds([{ id: 'a' }, { id: 'b' }], [{ id: 'a' }, { id: 'c' }])).toBe(false);
    expect(sameGraphNodeIds([{ id: 'a' }], [{ id: 'a' }, { id: 'b' }])).toBe(false);
  });

  it('finds selected element detail across refreshed viz panels (U5-18)', () => {
    const panels = toPanels({
      kind: 'graph',
      nodes: [{ id: 'sf-1', label: 'Updated title', summary: 'Fresh summary' }],
      edges: [{ source: 'sf-1', target: 'sf-1', label: 'self' }],
    });
    const detail = findDetailInPanels(panels, 'sf-1');
    expect(detail?.label).toBe('Updated title');
    expect(findDetailInPanels(panels, 'missing-id')).toBeNull();
  });

  it('brightens dark-mode first palette colors and keeps distinct impact colors (U5-37 / U5-20)', () => {
    expect(isDarkTheme('dark', false)).toBe(true);
    expect(isDarkTheme('light', true)).toBe(false);
    expect(isDarkTheme('auto', true)).toBe(true);
    expect(adaptDarkColor('#3346D3', true)).not.toBe('#3346D3');
    expect(adaptDarkColor('#4F46E5', true)).not.toBe('#4F46E5');
    expect(adaptDarkColor('#3346D3', false)).toBe('#3346D3');
    expect(new Set(Object.values(IMPACT_COLORS)).size).toBe(4);
  });
});

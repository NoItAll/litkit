import { describe, expect, it } from 'vitest';
import { type Candidate, type Capability, type CellValue, type CompareCell, type CompareTable, basisText, contrast, remaining, resultText } from './comparison';

const cell = (over: Partial<CompareCell> = {}): CompareCell => ({
  value: 'yes', note: '', owner: 'human', origin_actor: 'human', origin_model: null, check_state: 'checked', check_note: '', basis: 'tested', by: 'others', evidence: [], ...over,
});

describe('comparison', () => {
  it('says how well a cell is backed', () => {
    expect(basisText(cell())).toBe('tested by others');
    expect(basisText(cell({ basis: 'stated', by: 'authors' }))).toBe('stated by the authors');
    expect(basisText(cell({ basis: 'tested', by: '' }))).toBe('tested');
    expect(basisText(cell({ basis: '' }))).toBe('no evidence left');
    expect(basisText(cell({ basis: '', value: 'not_addressed' }))).toBe('');
  });

  it('shows a result with the conditions that are known', () => {
    const e = { id: 'q-1', kind: 'quote', text: '', result: '88', metric: 'F1', dataset: '', setting: 'zero-shot' };
    expect(resultText(e)).toBe('88 · F1 · zero-shot');
    expect(resultText({ ...e, result: '' })).toBe('');
  });

  const cap = (id: string, essential = false): Capability => ({ id, name: `Can ${id}`, description: '', essential, owner: 'human', mixed_conditions: false });
  const row = (id: string, values: Record<string, CellValue | CompareCell>): Candidate => ({
    id, ref: `mo-${id}`, type: 'explanation', name: id, owner: 'human', withdrawn: false, source_slug: null, source_ids: [], aims: [], critiques: [],
    cells: Object.fromEntries(Object.entries(values).map(([k, v]) => [k, typeof v === 'string' ? cell({ value: v }) : v])),
  });
  const table = (capabilities: Capability[], ...candidates: Candidate[]): CompareTable => ({ type: 'explanation', candidates, capabilities, suggested: [] });
  const ids = (l: { id: string }[]) => l.map((x) => x.id);
  const all = { checkedOnly: false, differences: true, picked: new Set<string>() };

  it('hides capabilities on which everyone agrees, but never one with a gap', () => {
    const t = table([cap('a'), cap('b'), cap('c'), cap('d')], row('x', { a: 'yes', b: 'yes', c: 'yes' }), row('y', { a: 'yes', b: 'no' }));
    expect(ids(contrast(t, all).capabilities)).toEqual(['b', 'c', 'd']);
    expect(contrast(t, all).agreed).toBe(1);
    expect(ids(contrast(t, { ...all, differences: false }).capabilities)).toEqual(['a', 'b', 'c', 'd']);
    expect(ids(contrast(table([cap('a')], row('x', { a: 'yes' })), all).capabilities)).toEqual(['a']);
  });

  it('puts two candidates side by side and compares only those', () => {
    const t = table([cap('a')], row('x', { a: 'yes' }), row('y', { a: 'yes' }), row('z', { a: 'no' }));
    expect(ids(contrast(t, all).capabilities)).toEqual(['a']);
    const two = contrast(t, { ...all, picked: new Set(['x', 'y']) });
    expect([ids(two.candidates), ids(two.capabilities)]).toEqual([['x', 'y'], []]);
    expect(contrast(t, { ...all, picked: new Set(['x']) }).candidates).toHaveLength(3);
  });

  it('rules out only on a clear no; gaps stay open', () => {
    const caps = [cap('a', true), cap('b', true), cap('c')];
    const t = table(caps, row('x', { a: 'yes', b: 'yes', c: 'no' }), row('y', { a: 'yes', b: 'partly' }), row('z', { a: 'no' }), row('w', { a: cell({ value: 'no', check_state: 'rejected' }), b: 'yes' }));
    const r = remaining(t, false)!;
    expect(ids(r.meets)).toEqual(['x']);
    expect(r.open.map((o) => [o.candidate.id, o.missing])).toEqual([['y', ['Can b']], ['w', ['Can a']]]);
    expect(r.out.map((o) => [o.candidate.id, o.missing])).toEqual([['z', ['Can a']]]);
    expect(remaining(table([cap('a')], row('x', {})), false)).toBeNull();
  });

  it('counts only approved cells when asked to', () => {
    const t = table([cap('a', true)], row('x', { a: cell({ value: 'no', check_state: 'unchecked' }) }));
    expect(remaining(t, false)!.out).toHaveLength(1);
    expect(remaining(t, true)!.open).toHaveLength(1);
  });
});

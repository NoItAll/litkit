import { describe, expect, it } from 'vitest';
import { buildAbstractPreview, findHighlightSpans, splitAbstractSentences } from './abstract-preview';

describe('abstract-preview helpers', () => {
  const sampleAbstract =
    'Background context introduces the general challenge of scaling software engineering practices in distributed organizations. ' +
    'We evaluate pair programming with AI assistants (e.g., copilots) across 42 teams. ' +
    'Results from Smith et al. show a 23.5% reduction in onboarding time. ' +
    'Finally, we discuss long-term maintenance implications and future research directions for engineering managers.';

  it('splits sentences while preserving abbreviations and decimals', () => {
    const sents = splitAbstractSentences(sampleAbstract);
    expect(sents).toHaveLength(4);
    expect(sents[1]).toBe('We evaluate pair programming with AI assistants (e.g., copilots) across 42 teams.');
    expect(sents[2]).toBe('Results from Smith et al. show a 23.5% reduction in onboarding time.');
  });

  it('highlights exact verbatim spans and builds a compact snippet with ellipses plus full abstract', () => {
    const reason = 'We evaluate pair programming with AI assistants (e.g., copilots) across 42 teams.';
    const prev = buildAbstractPreview(sampleAbstract, reason, { contextChars: 45 });
    expect(prev.hasAbstract).toBe(true);
    expect(prev.hasMatch).toBe(true);
    expect(prev.truncated).toBe(true);

    const hlSnippet = prev.snippetSegments.filter((s) => s.highlight).map((s) => s.text);
    expect(hlSnippet).toEqual([reason]);
    expect(prev.snippetSegments[0].text).toBe('…');
    expect(prev.snippetSegments[prev.snippetSegments.length - 1].text).toBe('…');

    const fullJoined = prev.fullSegments.map((s) => s.text).join('');
    expect(fullJoined).toBe(sampleAbstract);
    expect(prev.fullSegments.filter((s) => s.highlight).map((s) => s.text)).toEqual([reason]);
  });

  it('matches case, whitespace, curly quotes, and quoted sub-passages tolerantly', () => {
    const abs = 'The authors report “significant improvements in developer onboarding” across all cohorts.';
    const reason = 'Relevant because "significant improvements in developer onboarding" fits our review.';
    const spans = findHighlightSpans(abs, reason);
    expect(spans).toHaveLength(1);
    expect(abs.slice(spans[0].start, spans[0].end)).toBe('significant improvements in developer onboarding');
  });

  it('falls back cleanly when no verbatim match exists or abstract is empty', () => {
    const noMatch = buildAbstractPreview(sampleAbstract, 'Completely paraphrased unrelated wording.', {
      fallbackSnippetChars: 80,
    });
    expect(noMatch.hasAbstract).toBe(true);
    expect(noMatch.hasMatch).toBe(false);
    expect(noMatch.truncated).toBe(true);
    expect(noMatch.snippetSegments[0].text.endsWith('…')).toBe(true);

    const empty = buildAbstractPreview('', 'Some reason');
    expect(empty.hasAbstract).toBe(false);
    expect(empty.hasMatch).toBe(false);
    expect(empty.snippetSegments).toEqual([]);
  });

  it('preserves exact offsets across multi-char lowercase expansion (İ) and leading whitespace', () => {
    const abs = '  In İstanbul hospitals, clinicians adopted checklist protocols across every unit.';
    const reason = 'clinicians adopted checklist protocols across every unit.';
    const spans = findHighlightSpans(abs, reason);
    expect(spans).toHaveLength(1);
    expect(abs.slice(spans[0].start, spans[0].end)).toBe(reason);

    const prev = buildAbstractPreview(abs, reason);
    expect(prev.hasMatch).toBe(true);
    expect(prev.fullSegments.filter((s) => s.highlight).map((s) => s.text)).toEqual([reason]);
  });
});

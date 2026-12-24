import '@angular/compiler';
import { describe, expect, it } from 'vitest';
import {
  annotationLocationLabel,
  buildAnnotationJumpTarget,
  filterAnnotationsOverview,
  hasAnnotationComment,
  parseAnnotationSectionLines,
  sortAnnotationsByLocation,
} from '../shared/annotations-overview.component';

describe('AnnotationsOverview helpers', () => {
  it('parses line ranges, formats labels, and preserves line locators in jump targets', () => {
    expect(parseAnnotationSectionLines({ section: 'l.12' })).toEqual([12, 12]);
    expect(parseAnnotationSectionLines({ section: 'l.12-18' })).toEqual([12, 18]);
    expect(parseAnnotationSectionLines({ section: 'l.4–9' })).toEqual([4, 9]);
    expect(parseAnnotationSectionLines({ section: 'L. 7 - 11' })).toEqual([7, 11]);
    expect(parseAnnotationSectionLines({ line: 14 })).toEqual([14, 14]);
    expect(parseAnnotationSectionLines({ section: 'Intro' })).toBeNull();

    expect(annotationLocationLabel({ page: 3 }, null)).toBe('p. 3');
    expect(annotationLocationLabel({ section: 'l.5-8' }, null)).toBe('l. 5–8');
    expect(annotationLocationLabel({ section: 'l.5' }, null)).toBe('l. 5');
    expect(annotationLocationLabel({}, null)).toBe('');

    const pdfTextJump = buildAnnotationJumpTarget(
      { id: 'ann-1', page: 4, section: 'l.18-20', text: 'Key finding' },
      7,
    );
    expect(pdfTextJump).toEqual({
      page: 4,
      line: 18,
      rects: undefined,
      quote: 'Key finding',
      annotationId: 'ann-1',
      seq: 7,
    });
    expect(buildAnnotationJumpTarget({ id: 'ann-2', section: 'l.9', text: 'Line quote' }, 8)).toEqual({
      line: 9,
      quote: 'Line quote',
      annotationId: 'ann-2',
      seq: 8,
    });
  });

  it('detects annotation comments and sorts sequentially by page/y or line', () => {
    expect(hasAnnotationComment({ note: 'Check sample size' })).toBe(true);
    expect(hasAnnotationComment({ note: '   ' })).toBe(false);
    expect(hasAnnotationComment({})).toBe(false);

    const anns = [
      { id: 'a3', page: 5, rects: [[0.1, 0.2, 0.5, 0.25]], text: 'Page 5', note: 'Later' },
      { id: 'a2', page: 2, rects: [[0.1, 0.7, 0.5, 0.75]], text: 'Page 2 bottom', note: '' },
      { id: 'a1', page: 2, rects: [[0.1, 0.2, 0.5, 0.25]], text: 'Page 2 top', note: 'First' },
    ];
    expect(sortAnnotationsByLocation(anns).map((a) => a['id'])).toEqual(['a1', 'a2', 'a3']);
  });

  it('filters by commentsOnly, color, and search query across comments, quotes, and locations', () => {
    const anns = [
      { id: '1', page: 4, color: 'yellow', text: 'Memory recall rose by 20%', note: 'Verify control group' },
      { id: '2', page: 1, color: 'yellow', text: 'Introduction overview', note: '' },
      { id: '3', page: 2, color: 'red', text: 'Small sample limitation', note: 'Flag in thesis grade' },
    ];

    const commented = filterAnnotationsOverview(anns, {
      color: 'all',
      commentsOnly: true,
      query: '',
      source: null,
    });
    expect(commented.map((a) => a['id'])).toEqual(['3', '1']);

    const byColor = filterAnnotationsOverview(anns, {
      color: 'red',
      commentsOnly: false,
      query: '',
      source: null,
    });
    expect(byColor.map((a) => a['id'])).toEqual(['3']);

    const byCommentText = filterAnnotationsOverview(anns, {
      color: 'all',
      commentsOnly: true,
      query: 'control group',
      source: null,
    });
    expect(byCommentText.map((a) => a['id'])).toEqual(['1']);

    const byPage = filterAnnotationsOverview(anns, {
      color: 'all',
      commentsOnly: false,
      query: 'p. 2',
      source: null,
    });
    expect(byPage.map((a) => a['id'])).toEqual(['3']);
  });
});

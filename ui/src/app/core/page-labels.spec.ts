import { describe, expect, it } from 'vitest';
import {
  computePageOffset,
  describePageNumbering,
  formatPageBadge,
  formatPageInputValue,
  formatPageRef,
  formatPageSeparator,
  hasReferencePageLabels,
  offsetToAnchorPair,
  pageLabelFor,
  resolvePageLabelInput,
} from './page-labels';

describe('Reference page label helpers', () => {
  const thesis = {
    pages: 5,
    page_labels: ['', 'i', 'ii', '1', '2'],
    pdf_page_labels: ['', 'i', 'ii', '1', '2'],
    page_offset: null,
  };

  const plain = {
    pages: 5,
    page_labels: [],
    pdf_page_labels: [],
    page_offset: null,
  };

  it('detects reference page labels and formats citations cleanly', () => {
    expect(hasReferencePageLabels(thesis)).toBe(true);
    expect(hasReferencePageLabels(plain)).toBe(false);

    expect(pageLabelFor(thesis, 1)).toBe('');
    expect(pageLabelFor(thesis, 2)).toBe('i');
    expect(pageLabelFor(thesis, 4)).toBe('1');
    expect(pageLabelFor(plain, 4)).toBe('');

    expect(formatPageRef(thesis, 1)).toBe('PDF p. 1');
    expect(formatPageRef(thesis, 2)).toBe('p. i');
    expect(formatPageRef(thesis, 4)).toBe('p. 1');
    expect(formatPageRef(plain, 4)).toBe('p. 4');
    expect(formatPageRef(thesis, null)).toBe('');
  });

  it('formats page badges, text separators, and toolbar input values', () => {
    expect(formatPageBadge(thesis, 1)).toBe('PDF p. 1');
    expect(formatPageBadge(thesis, 2)).toBe('p. i (2)');
    expect(formatPageBadge(thesis, 4)).toBe('p. 1 (4)');
    expect(formatPageBadge(plain, 4)).toBe('p. 4');

    expect(formatPageSeparator(thesis, 1)).toBe('PDF Page 1');
    expect(formatPageSeparator(thesis, 4)).toBe('Page 1 (PDF 4)');
    expect(formatPageSeparator(plain, 4)).toBe('Page 4');

    expect(formatPageInputValue(thesis, 1)).toBe('#1');
    expect(formatPageInputValue(thesis, 2)).toBe('i');
    expect(formatPageInputValue(thesis, 4)).toBe('1');
    expect(formatPageInputValue(plain, 4)).toBe('4');
  });

  it('resolves reference label and technical #N page input', () => {
    expect(resolvePageLabelInput(thesis, '1')).toBe(4);
    expect(resolvePageLabelInput(thesis, '2')).toBe(5);
    expect(resolvePageLabelInput(thesis, 'ii')).toBe(3);
    expect(resolvePageLabelInput(thesis, 'II')).toBe(3);
    expect(resolvePageLabelInput(thesis, '#2')).toBe(2);
    expect(resolvePageLabelInput(thesis, '#99')).toBe(5);
    expect(resolvePageLabelInput(thesis, 'unknown')).toBeNull();
    // Absent numeric label on a labelled PDF returns null instead of jumping to technical page N
    const journal = { pages: 3, page_labels: ['114', '115', '116'], pdf_page_labels: [], page_offset: 113 };
    expect(resolvePageLabelInput(journal, '115')).toBe(2);
    expect(resolvePageLabelInput(journal, '110')).toBeNull();
    expect(resolvePageLabelInput(journal, '#2')).toBe(2);
    expect(resolvePageLabelInput(plain, '3')).toBe(3);

    // Malformed # inputs return null instead of jumping to page 1 or clamping floats/scientific notation
    expect(resolvePageLabelInput(thesis, '#')).toBeNull();
    expect(resolvePageLabelInput(thesis, '# ')).toBeNull();
    expect(resolvePageLabelInput(thesis, '#0')).toBeNull();
    expect(resolvePageLabelInput(thesis, '#-2')).toBeNull();
    expect(resolvePageLabelInput(thesis, '#1.5')).toBeNull();
    expect(resolvePageLabelInput(thesis, '#abc')).toBeNull();
    expect(resolvePageLabelInput(thesis, '#1e2')).toBeNull();
    expect(resolvePageLabelInput(thesis, '# 2')).toBe(2);
  });

  it('converts between anchor pairs, offsets, and descriptions', () => {
    // Cover + 3 TOC pages -> PDF page 5 = Ref page 1 -> offset -4
    expect(computePageOffset(5, 1)).toBe(-4);
    expect(offsetToAnchorPair(-4)).toEqual({ pdfPage: 5, refPage: 1 });
    // Journal article starting at p. 114 -> PDF page 1 = Ref page 114 -> offset +113
    expect(computePageOffset(1, 114)).toBe(113);
    expect(offsetToAnchorPair(113)).toEqual({ pdfPage: 1, refPage: 114 });

    expect(describePageNumbering({ ...plain, page_offset: -4 })).toContain('PDF page 5 = page 1');
    expect(describePageNumbering({ ...plain, page_offset: 113 })).toContain('PDF page 1 = page 114');
    expect(describePageNumbering(thesis)).toContain('Embedded PDF labels');
    expect(describePageNumbering(plain)).toContain('Technical PDF pages');
  });
});

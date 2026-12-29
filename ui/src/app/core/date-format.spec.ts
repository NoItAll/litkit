import { describe, expect, it } from 'vitest';
import { formatDate, formatDateTime, formatWhen, parseTimestamp } from './date-format';

describe('date-format helpers (U8-26)', () => {
  const now = new Date('2026-12-21T15:30:00Z');

  it('parses ISO-8601, SQLite UTC strings, numbers, Dates, and rejects invalid inputs', () => {
    expect(parseTimestamp('2026-12-21T09:05:00Z')?.toISOString()).toBe('2026-12-21T09:05:00.000Z');
    expect(parseTimestamp('2026-12-21 09:05:00')?.toISOString()).toBe('2026-12-21T09:05:00.000Z');
    expect(parseTimestamp(now.getTime())?.getTime()).toBe(now.getTime());
    expect(parseTimestamp(now)?.getTime()).toBe(now.getTime());
    expect(parseTimestamp('')).toBeNull();
    expect(parseTimestamp(null)).toBeNull();
    expect(parseTimestamp(undefined)).toBeNull();
    expect(parseTimestamp('not-a-date')).toBeNull();
  });

  it('formats same-day timestamps as "Today HH:MM" instead of a bare time', () => {
    expect(formatWhen('2026-12-21T09:05:00Z', now, { utc: true })).toBe('Today 09:05');
    expect(formatWhen('2026-12-21T22:36:00Z', now, { utc: true })).toBe('Today 22:36');
  });

  it('always shows month, day, and year for earlier dates including past years', () => {
    expect(formatWhen('2026-12-20T18:00:00Z', now, { utc: true })).toBe('Dec 20, 2026');
    expect(formatWhen('2026-01-03T12:00:00Z', now, { utc: true })).toBe('Jan 3, 2026');
    expect(formatWhen('2025-12-21T10:36:00Z', now, { utc: true })).toBe('Dec 21, 2025');
    expect(formatWhen('2023-07-04T00:00:00Z', now, { utc: true })).toBe('Jul 4, 2023');
    expect(formatWhen('', now, { utc: true })).toBe('');
  });

  it('formats full dates and full date-times consistently', () => {
    expect(formatDate('2025-03-09T08:15:00Z', { utc: true })).toBe('Mar 9, 2025');
    expect(formatDateTime('2025-03-09T08:05:00Z', { utc: true })).toBe('Mar 9, 2025, 08:05');
    expect(formatDate(null)).toBe('');
    expect(formatDateTime('invalid')).toBe('');
  });
});

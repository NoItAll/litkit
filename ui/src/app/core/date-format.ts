/**
 * Consistent date/time formatting helpers across the UI (U8-26).
 * - Always shows the year on dates ("Dec 21, 2025") so older items are unambiguous.
 * - Shows "Today HH:MM" for same-day timestamps instead of a bare time.
 * - Provides full date+time strings for tooltips and version/job logs.
 */

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

const SQLITE_UTC_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/;

export interface DateFormatOptions {
  /** Format in UTC instead of local timezone (useful for tests or UTC displays). */
  utc?: boolean;
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

export function parseTimestamp(input: string | number | Date | null | undefined): Date | null {
  if (input === null || input === undefined || input === '') return null;
  if (input instanceof Date) {
    return Number.isNaN(input.getTime()) ? null : input;
  }
  if (typeof input === 'number') {
    const d = new Date(input);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const raw = String(input).trim();
  if (!raw) return null;
  const normalized = SQLITE_UTC_RE.test(raw) ? `${raw.replace(' ', 'T')}Z` : raw;
  const d = new Date(normalized);
  return Number.isNaN(d.getTime()) ? null : d;
}

function parts(d: Date, utc: boolean): { y: number; m: number; day: number; h: number; min: number } {
  return utc
    ? {
        y: d.getUTCFullYear(),
        m: d.getUTCMonth(),
        day: d.getUTCDate(),
        h: d.getUTCHours(),
        min: d.getUTCMinutes(),
      }
    : {
        y: d.getFullYear(),
        m: d.getMonth(),
        day: d.getDate(),
        h: d.getHours(),
        min: d.getMinutes(),
      };
}

/** Formats a date as compact "Mon D" (e.g. for chat-history rows). */
export function formatShortMonthDay(
  input: unknown,
  options: DateFormatOptions = {},
): string {
  if (typeof input !== 'string' && typeof input !== 'number' && !(input instanceof Date)) return '';
  const d = parseTimestamp(input);
  if (!d) return '';
  const p = parts(d, Boolean(options.utc));
  return `${SHORT_MONTHS[p.m]} ${p.day}`;
}

/** Formats a date as "Mon D, YYYY" (always including the year). */
export function formatDate(
  input: string | number | Date | null | undefined,
  options: DateFormatOptions = {},
): string {
  const d = parseTimestamp(input);
  if (!d) return '';
  const p = parts(d, Boolean(options.utc));
  return `${SHORT_MONTHS[p.m]} ${p.day}, ${p.y}`;
}

/** Formats a full date and 24-hour time as "Mon D, YYYY, HH:MM" (suitable for tooltips and logs). */
export function formatDateTime(
  input: string | number | Date | null | undefined,
  options: DateFormatOptions = {},
): string {
  const d = parseTimestamp(input);
  if (!d) return '';
  const p = parts(d, Boolean(options.utc));
  return `${SHORT_MONTHS[p.m]} ${p.day}, ${p.y}, ${pad2(p.h)}:${pad2(p.min)}`;
}

/**
 * Formats a timestamp consistently for lists and activity items:
 * - Same calendar day as `now`: "Today HH:MM"
 * - Any other day (including past years): "Mon D, YYYY"
 */
export function formatWhen(
  input: string | number | Date | null | undefined,
  now: Date = new Date(),
  options: DateFormatOptions = {},
): string {
  const d = parseTimestamp(input);
  if (!d) return '';
  const utc = Boolean(options.utc);
  const p = parts(d, utc);
  const n = parts(now, utc);
  if (p.y === n.y && p.m === n.m && p.day === n.day) {
    return `Today ${pad2(p.h)}:${pad2(p.min)}`;
  }
  return `${SHORT_MONTHS[p.m]} ${p.day}, ${p.y}`;
}

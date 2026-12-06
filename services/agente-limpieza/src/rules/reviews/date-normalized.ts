import type { FieldRule, ReviewDoc } from '../types.js';

// Numbers above this are Unix timestamps in milliseconds; below, in seconds.
const MILLISECONDS_THRESHOLD = 1e12;

function utcDate(year: number, month: number, day: number): Date | null {
  const date = new Date(Date.UTC(year, month - 1, day));
  // Rejects overflowing dates such as 31/02, which Date.UTC would roll into March.
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? date : null;
}

function parseDate(value: unknown): Date | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value > MILLISECONDS_THRESHOLD ? value : value * 1000);
  }
  if (typeof value !== 'string') return null;
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (iso) return utcDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  // Always day/month/year, even when both readings would be valid.
  const dmy = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value.trim());
  if (dmy) return utcDate(Number(dmy[3]), Number(dmy[2]), Number(dmy[1]));
  return null;
}

export const dateNormalized: FieldRule<ReviewDoc> = {
  name: 'date_normalized',
  apply(review) {
    const { date: before } = review;
    if (before === null || (before instanceof Date && !Number.isNaN(before.getTime()))) return null;
    const date = parseDate(before);
    return { set: { date }, before: before ?? null, after: date };
  },
};

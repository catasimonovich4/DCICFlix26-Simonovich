import type { FieldRule, MovieDoc } from '../types.js';

const MIN_YEAR = 1880;

function parseYear(value: unknown): number | null {
  if (typeof value === 'number') {
    // Negative years carry the right digits with a stray sign (e.g. -2010 for a 2010 release).
    return Number.isInteger(value) ? Math.abs(value) : null;
  }
  if (typeof value === 'string') {
    const match = /\d{4}/.exec(value);
    return match ? Number(match[0]) : null;
  }
  return null;
}

export const yearNormalized: FieldRule<MovieDoc> = {
  name: 'year_normalized',
  apply(movie) {
    if (movie.year === null || movie.year === undefined) return null;
    const parsed = parseYear(movie.year);
    const maxYear = new Date().getUTCFullYear() + 1;
    const year = parsed !== null && parsed >= MIN_YEAR && parsed <= maxYear ? parsed : null;
    return year === movie.year ? null : { set: { year }, before: movie.year, after: year };
  },
};

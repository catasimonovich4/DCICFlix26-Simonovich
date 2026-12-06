import type { FieldRule, MovieDoc } from '../types.js';

function toRating(value: unknown): number | null {
  const rating = typeof value === 'string' ? (value.trim() === '' ? NaN : Number(value)) : value;
  return typeof rating === 'number' && rating >= 0 && rating <= 10 ? rating : null;
}

function toVotes(value: unknown): number | null {
  // "1,109,724" uses thousands separators.
  const votes = typeof value === 'string' ? (value.trim() === '' ? NaN : Number(value.replaceAll(',', ''))) : value;
  return typeof votes === 'number' && Number.isInteger(votes) && votes >= 0 ? votes : null;
}

export const imdbNormalized: FieldRule<MovieDoc> = {
  name: 'imdb_normalized',
  apply(movie) {
    const imdb: unknown = movie.imdb;
    if (typeof imdb !== 'object' || imdb === null) return null;
    const { rating, votes } = imdb as { rating?: unknown; votes?: unknown };
    const set: Record<string, unknown> = {};
    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    for (const [field, value, normalized] of [
      ['rating', rating, toRating(rating)],
      ['votes', votes, toVotes(votes)],
    ] as const) {
      if (value === undefined || value === normalized) continue;
      set[`imdb.${field}`] = normalized;
      before[field] = value;
      after[field] = normalized;
    }
    return Object.keys(set).length === 0 ? null : { set, before, after };
  },
};

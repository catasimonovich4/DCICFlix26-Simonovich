import { isDeepStrictEqual } from 'node:util';
import type { FieldRule, MovieDoc } from '../types.js';

const SEPARATORS = /[,/|]/;

function toGenres(value: unknown): string[] {
  const parts: unknown[] = typeof value === 'string' ? value.split(SEPARATORS) : Array.isArray(value) ? value : [];
  const genres = parts
    .filter((part): part is string => typeof part === 'string')
    .flatMap((part) => part.split(SEPARATORS))
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return [...new Set(genres)];
}

export const genresNormalized: FieldRule<MovieDoc> = {
  name: 'genres_normalized',
  apply(movie) {
    const genres = toGenres(movie.genres);
    if (isDeepStrictEqual(genres, movie.genres)) return null;
    return { set: { genres }, before: movie.genres ?? null, after: genres };
  },
};

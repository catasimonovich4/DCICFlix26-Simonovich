import { describe, expect, it } from 'vitest';
import { genresNormalized } from '../src/rules/movies/genres-normalized.js';
import { imdbNormalized } from '../src/rules/movies/imdb-normalized.js';
import { runtimeNormalized } from '../src/rules/movies/runtime-normalized.js';
import { titleTrimmed } from '../src/rules/movies/title-trimmed.js';
import { yearNormalized } from '../src/rules/movies/year-normalized.js';
import { movie } from './helpers.js';

describe('title_trimmed', () => {
  it('trims and collapses inner spaces', () => {
    expect(titleTrimmed.apply(movie({ title: '  The  Godfather ' }))?.after).toBe('The Godfather');
  });

  it('leaves a clean title alone', () => {
    expect(titleTrimmed.apply(movie({ title: 'Heat' }))).toBeNull();
  });
});

describe('year_normalized', () => {
  it.each([
    ['1981è', 1981],
    ['circa 1934', 1934],
    ['1994', 1994],
    [-2010, 2010],
  ])('%j → %j', (year, expected) => {
    expect(yearNormalized.apply(movie({ year }))).toMatchObject({ set: { year: expected }, before: year, after: expected });
  });

  it.each([['unknown'], [1700], [3000], [2015.5]])('%j has no valid year → null', (year) => {
    expect(yearNormalized.apply(movie({ year }))?.after).toBeNull();
  });

  it('leaves numeric years and missing ones alone', () => {
    expect(yearNormalized.apply(movie({ year: 1994 }))).toBeNull();
    expect(yearNormalized.apply(movie({ year: null }))).toBeNull();
    expect(yearNormalized.apply(movie())).toBeNull();
  });
});

describe('runtime_normalized', () => {
  it.each([
    ['100 min', 100],
    ['100', 100],
    ['1h 15m', 75],
    ['2h', 120],
    [-95, 95],
    ['-90 min', 90],
  ])('%j → %j minutes', (runtime, expected) => {
    expect(runtimeNormalized.apply(movie({ runtime }))?.after).toBe(expected);
  });

  it.each([['about two hours'], [92.5]])('%j cannot be read → null', (runtime) => {
    expect(runtimeNormalized.apply(movie({ runtime }))?.after).toBeNull();
  });

  it('leaves integer minutes alone', () => {
    expect(runtimeNormalized.apply(movie({ runtime: 100 }))).toBeNull();
  });
});

describe('genres_normalized', () => {
  it.each([
    ['Action, Drama', ['Action', 'Drama']],
    ['Action/Comedy', ['Action', 'Comedy']],
    ['Horror|Thriller', ['Horror', 'Thriller']],
    [['Action, Drama', 'Drama'], ['Action', 'Drama']],
    [['Crime', ' Crime '], ['Crime']],
  ])('%j → %j', (genres, expected) => {
    expect(genresNormalized.apply(movie({ genres }))?.after).toEqual(expected);
  });

  it('turns a missing value into an empty list', () => {
    expect(genresNormalized.apply(movie())?.after).toEqual([]);
  });

  it('leaves a clean list alone', () => {
    expect(genresNormalized.apply(movie({ genres: ['Drama', 'Romance'] }))).toBeNull();
  });
});

describe('imdb_normalized', () => {
  it('parses numbers stored as text, thousands separators included', () => {
    expect(imdbNormalized.apply(movie({ imdb: { rating: '7.5', votes: '1,109,724' } }))).toEqual({
      set: { 'imdb.rating': 7.5, 'imdb.votes': 1109724 },
      before: { rating: '7.5', votes: '1,109,724' },
      after: { rating: 7.5, votes: 1109724 },
    });
  });

  it.each([[60], [-1], ['']])('rating %j outside 0–10 → null', (rating) => {
    expect(imdbNormalized.apply(movie({ imdb: { rating } }))?.set).toEqual({ 'imdb.rating': null });
  });

  it('leaves valid values and a missing imdb alone', () => {
    expect(imdbNormalized.apply(movie({ imdb: { rating: 8.1, votes: 1200 } }))).toBeNull();
    expect(imdbNormalized.apply(movie())).toBeNull();
  });
});

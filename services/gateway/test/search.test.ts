import { ObjectId, type Db } from 'mongodb';
import { describe, expect, it } from 'vitest';
import { MovieSearch } from '../src/search.js';

interface Movie {
  title: string;
  year?: number;
  genres?: string[];
  directors?: string[];
  cast?: string[];
  votes?: number;
}

function searchOver(movies: Movie[]): MovieSearch {
  const docs = movies.map(({ votes, ...movie }) => ({ _id: new ObjectId(), ...movie, imdb: { rating: 7, votes } }));
  const db = {
    collection: (name: string) => ({
      findOne: async () => ({ _id: 'global', phase: 'listo', cleaning: { finishedAt: new Date('2026-12-01') } }),
      find: () => ({ toArray: async () => (name === 'movies' ? docs : []) }),
    }),
  } as unknown as Db;
  return new MovieSearch(() => db);
}

const titles = (result: { items: { title: string }[] }) => result.items.map(({ title }) => title);

describe('MovieSearch', () => {
  const search = searchOver([
    { title: 'Drama Queen', year: 2001, genres: ['Comedy'], votes: 10 },
    { title: 'Heat', year: 1995, genres: ['Crime', 'Drama'], directors: ['Michael Mann'], votes: 600_000 },
    { title: 'The Insider', year: 1999, genres: ['Drama'], directors: ['Michael Mann'], votes: 170_000 },
    { title: 'Collateral', year: 2004, genres: ['Thriller'], cast: ['Tom Cruise', 'Jamie Foxx'], votes: 400_000 },
    { title: '(500) Days of Summer', year: 2009, genres: ['Romance'], votes: 500_000 },
    { title: 'Mann & Machine', year: 1992, genres: ['Sci-Fi'], votes: 5 },
  ]);

  it('ranks title matches first, then people, then genres; more votes first within a rank', async () => {
    expect(titles(await search.search('drama', undefined, 1, 10))).toEqual(['Drama Queen', 'Heat', 'The Insider']);
    expect(titles(await search.search('mann', undefined, 1, 10))).toEqual(['Mann & Machine', 'Heat', 'The Insider']);
  });

  it('says why a movie matched when it was not by title', async () => {
    const { items } = await search.search('foxx', undefined, 1, 10);
    expect(items).toEqual([expect.objectContaining({ title: 'Collateral', match: { field: 'cast', value: 'Jamie Foxx' } })]);
    const byYear = await search.search('1995', undefined, 1, 10);
    expect(byYear.items[0]).toMatchObject({ title: 'Heat', match: { field: 'year', value: '1995' } });
  });

  it('is case-insensitive and filters by genre', async () => {
    expect(titles(await search.search('MICHAEL', 'Crime', 1, 10))).toEqual(['Heat']);
  });

  it('treats regular-expression characters as plain text', async () => {
    expect(titles(await search.search('(500)', undefined, 1, 10))).toEqual(['(500) Days of Summer']);
    expect((await search.search('.*', undefined, 1, 10)).total).toBe(0);
    expect((await search.search('[', undefined, 1, 10)).total).toBe(0);
    expect(titles(await search.search('&', undefined, 1, 10))).toEqual(['Mann & Machine']);
  });

  it('pages the ranked results and reports the total', async () => {
    const all = titles(await search.search('a', undefined, 1, 50));
    const page1 = await search.search('a', undefined, 1, 2);
    const page2 = await search.search('a', undefined, 2, 2);
    expect(page1).toMatchObject({ total: all.length, page: 1, pageSize: 2 });
    expect([...titles(page1), ...titles(page2)]).toEqual(all.slice(0, 4));
    expect((await search.search('a', undefined, 99, 2)).items).toEqual([]);
  });
});

import { ObjectId } from 'mongodb';
import { describe, expect, it } from 'vitest';
import { deduplicateMovies, duplicateKey, normalizeTitle, pickWinner, planMerges } from '../src/rules/movies/deduplicate.js';
import { auditLog, fakeDb, movie, review } from './helpers.js';

describe('normalizeTitle', () => {
  it.each([
    ['The Cross of Iron', 'cross of iron'],
    ['Cross of Iron', 'cross of iron'],
    ['Cross of Iron, The', 'cross of iron'],
    ['  CROSS  OF IRON ', 'cross of iron'],
    ['A Beautiful Mind', 'beautiful mind'],
    ['An Education', 'education'],
    ['Léon: The Professional', 'leon the professional'],
    ['Amélie', 'amelie'],
    ['Schindler’s List', 'schindlers list'],
  ])('%j → %j', (title, expected) => {
    expect(normalizeTitle(title)).toBe(expected);
  });

  it('only drops an article that starts the title', () => {
    expect(normalizeTitle('Theater of Blood')).toBe('theater of blood');
    expect(normalizeTitle('Annie Hall')).toBe('annie hall');
    expect(normalizeTitle('The')).toBe('the');
  });
});

describe('duplicateKey', () => {
  const peckinpah = { year: 1977, directors: ['Sam Peckinpah'] };

  it('matches the article and case variants of the dataset', () => {
    expect(duplicateKey(movie({ title: 'The Cross of Iron', ...peckinpah }))).toBe(
      duplicateKey(movie({ title: 'Cross of Iron', ...peckinpah })),
    );
  });

  it('needs the same year and first director', () => {
    const key = duplicateKey(movie({ title: 'Cross of Iron', ...peckinpah }));
    expect(duplicateKey(movie({ title: 'Cross of Iron', year: 1978, directors: ['Sam Peckinpah'] }))).not.toBe(key);
    expect(duplicateKey(movie({ title: 'Cross of Iron', year: 1977, directors: ['Someone Else'] }))).not.toBe(key);
  });

  // Same year and director, different films: a fuzzy comparison would have merged them.
  it.each([
    ['Nymphomaniac: Vol. I', 'Nymphomaniac: Vol. II', 2013, 'Lars von Trier'],
    ['Infernal Affairs 2', 'Infernal Affairs 3', 2003, 'Wai-Keung Lau'],
    ['The Disappearance of Eleanor Rigby: Her', 'The Disappearance of Eleanor Rigby: Him', 2013, 'Ned Benson'],
    ['Tai Chi Hero', 'Tai Chi Zero', 2012, 'Stephen Fung'],
  ])('does not merge %j and %j', (a, b, year, director) => {
    const first = movie({ title: a, year, directors: [director] });
    const second = movie({ title: b, year, directors: [director] });
    expect(duplicateKey(first)).not.toBe(duplicateKey(second));
    expect(planMerges([first, second])).toEqual([]);
  });
});

describe('pickWinner', () => {
  it('keeps the copy with more filled fields', () => {
    const sparse = movie({ title: 'Heat', plot: '', genres: [] });
    const full = movie({ title: 'Heat', plot: 'A heist.', genres: ['Crime'] });
    expect(pickWinner([sparse, full])).toBe(full);
  });

  it('breaks ties with the oldest _id', () => {
    const older = movie({ _id: new ObjectId('000000000000000000000001'), title: 'Heat' });
    const newer = movie({ _id: new ObjectId('000000000000000000000002'), title: 'Heat' });
    expect(pickWinner([newer, older])).toBe(older);
  });
});

describe('planMerges: title of the surviving copy', () => {
  const base = { year: 1977, directors: ['Sam Peckinpah'] };

  it('takes the title with the article from a losing copy', () => {
    const winner = movie({ title: 'Cross of Iron', plot: 'WWII.', ...base });
    const loser = movie({ title: 'The Cross of Iron', ...base });
    expect(planMerges([winner, loser])).toEqual([{ winner, losers: [loser], title: 'The Cross of Iron' }]);
  });

  it('prefers proper capitalization over a lowercase title with the article', () => {
    const winner = movie({ title: 'the cross of iron', plot: 'WWII.', ...base });
    const loser = movie({ title: 'Cross of Iron', ...base });
    expect(planMerges([winner, loser])[0].title).toBe('Cross of Iron');
  });

  it('keeps the winner title when no copy is better written', () => {
    const winner = movie({ title: 'The Cross of Iron', plot: 'WWII.', ...base });
    const loser = movie({ title: 'cross of iron', ...base });
    expect(planMerges([winner, loser])[0].title).toBe('The Cross of Iron');
  });
});

describe('deduplicateMovies', () => {
  it('moves the reviews, deletes the copies, fixes the title and audits each change', async () => {
    const base = { year: 1977, directors: ['Sam Peckinpah'] };
    const winner = movie({ title: 'Cross of Iron', plot: 'WWII.', ...base });
    const loser = movie({ title: 'The Cross of Iron', ...base });
    const other = movie({ title: 'Heat', year: 1995, directors: ['Michael Mann'] });
    const { db, writes } = fakeDb({ aggregate: [{ _id: loser._id, n: 3 }] });
    const audit = auditLog(db);

    const result = await deduplicateMovies(db, [winner, loser, other], audit);

    expect(result).toEqual({ movies: [winner, other], changes: 2 });
    expect(winner.title).toBe('The Cross of Iron');
    expect(writes.get('reviews')).toEqual([
      { updateMany: { filter: { movie_id: loser._id }, update: { $set: { movie_id: winner._id } } } },
    ]);
    expect(writes.get('movies')).toEqual([
      { updateOne: { filter: { _id: winner._id }, update: { $set: { title: 'The Cross of Iron' } } } },
      { deleteOne: { filter: { _id: loser._id } } },
    ]);
    expect(audit.counts.get('movie_deduplicated')).toBe(1);
    expect(audit.counts.get('title_from_duplicate')).toBe(1);
  });

  describe('a user who voted for two copies of a new merge', () => {
    const base = { title: 'Heat', year: 1995, directors: ['Michael Mann'] };
    const winner = () => movie({ ...base, plot: 'A heist.' });

    it('on a forced run keeps only the newest vote before moving the reviews, and audits it', async () => {
      const kept = winner();
      const copy = movie(base);
      const older = review({ movie_id: kept._id, user_id: 'usr_0001', rating: 2, date: new Date('2015-01-01') });
      const newer = review({ movie_id: copy._id, user_id: 'usr_0001', rating: 5, date: new Date('2016-01-01') });
      const alone = review({ movie_id: copy._id, user_id: 'usr_0002', rating: 4, date: new Date('2014-01-01') });
      const { db, writes } = fakeDb({
        indexes: ['movie_id_1_user_id_1_unique'],
        find: [older, newer, alone],
        aggregate: [{ _id: copy._id, n: 2 }],
      });
      const audit = auditLog(db);

      const result = await deduplicateMovies(db, [kept, copy], audit);

      expect(result.changes).toBe(2);
      // The losing vote is deleted first, so moving the copy's reviews cannot hit the unique index.
      expect(writes.get('reviews')).toEqual([
        { deleteOne: { filter: { _id: older._id } } },
        { updateMany: { filter: { movie_id: copy._id }, update: { $set: { movie_id: kept._id } } } },
      ]);
      expect(audit.counts.get('duplicate_vote_resolved')).toBe(1);
      expect(audit.counts.get('movie_deduplicated')).toBe(1);
    });

    it('on the first run leaves them to the duplicate-vote step: there is no unique index yet', async () => {
      const kept = winner();
      const copy = movie(base);
      const { db, writes } = fakeDb({
        find: [
          review({ movie_id: kept._id, user_id: 'usr_0001', date: new Date('2015-01-01') }),
          review({ movie_id: copy._id, user_id: 'usr_0001', date: new Date('2016-01-01') }),
        ],
        aggregate: [{ _id: copy._id, n: 1 }],
      });
      const audit = auditLog(db);

      expect((await deduplicateMovies(db, [kept, copy], audit)).changes).toBe(1);
      expect(writes.get('reviews')).toEqual([
        { updateMany: { filter: { movie_id: copy._id }, update: { $set: { movie_id: kept._id } } } },
      ]);
      expect(audit.counts.get('duplicate_vote_resolved')).toBeUndefined();
    });
  });

  it('changes nothing on clean data', async () => {
    const { db, writes } = fakeDb();
    const movies = [movie({ title: 'Heat', year: 1995, directors: ['Michael Mann'] })];
    expect(await deduplicateMovies(db, movies, auditLog(db))).toEqual({ movies, changes: 0 });
    expect(writes.size).toBe(0);
  });
});

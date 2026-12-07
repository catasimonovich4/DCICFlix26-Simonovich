import { ObjectId } from 'mongodb';
import { describe, expect, it } from 'vitest';
import { reviewAnonymized } from '../src/rules/reviews/anonymized.js';
import { dateNormalized } from '../src/rules/reviews/date-normalized.js';
import { resolveDuplicateVotes } from '../src/rules/reviews/duplicate-votes.js';
import { cleanJunkComments, isJunkComment } from '../src/rules/reviews/junk-comment.js';
import { ratingNormalized } from '../src/rules/reviews/rating-normalized.js';
import { ratingOutOfRange } from '../src/rules/reviews/rating-out-of-range.js';
import { auditLog, fakeDb, review } from './helpers.js';

describe('review_anonymized', () => {
  it.each([['usr_0001'], ['usr_2000']])('%s is an identified user', (user_id) => {
    expect(reviewAnonymized.apply(review({ user_id }))).toBeNull();
  });

  it.each([[''], ['usr_0000'], ['usr_2001'], ['user_12'], [undefined]])('%j becomes anonymous', (user_id) => {
    expect(reviewAnonymized.apply(review({ user_id }))).toEqual({
      set: { user_id: null, anonymous: true },
      before: { user_id: user_id ?? null },
      after: { user_id: null, anonymous: true },
    });
  });

  it('leaves an already anonymized review alone', () => {
    expect(reviewAnonymized.apply(review({ user_id: null, anonymous: true }))).toBeNull();
  });
});

describe('rating_normalized and rating_out_of_range', () => {
  it.each([
    ['4', 4],
    [' 5 ', 5],
    ['-2', -2],
    ['five', null],
  ])('text %j → %j', (rating, expected) => {
    expect(ratingNormalized.apply(review({ rating }))?.after).toBe(expected);
  });

  it.each([[0], [6], [-2], [3.5]])('%j is outside 1–5 → null', (rating) => {
    expect(ratingOutOfRange.apply(review({ rating }))?.after).toBeNull();
  });

  it('leaves valid and missing ratings alone', () => {
    expect(ratingNormalized.apply(review({ rating: 3 }))).toBeNull();
    expect(ratingOutOfRange.apply(review({ rating: 4 }))).toBeNull();
    expect(ratingOutOfRange.apply(review({ rating: null }))).toBeNull();
  });
});

describe('date_normalized', () => {
  it.each([
    ['25/12/2020', '2020-12-25'],
    // Always day/month, even when month/day would also be valid.
    ['03/04/2021', '2021-04-03'],
    ['2021-06-15', '2021-06-15'],
    [1600000000, '2020-09-13'],
    [1600000000000, '2020-09-13'],
  ])('%j → %s', (date, expected) => {
    const after = dateNormalized.apply(review({ date }))?.after;
    expect(after).toBeInstanceOf(Date);
    expect((after as Date).toISOString().slice(0, 10)).toBe(expected);
  });

  it.each([['yesterday'], ['31/02/2020'], ['2021-13-01']])('%j is not a date → null', (date) => {
    expect(dateNormalized.apply(review({ date }))).toMatchObject({ set: { date: null }, before: date });
  });

  it('leaves real dates and nulls alone', () => {
    expect(dateNormalized.apply(review({ date: new Date('2020-01-01') }))).toBeNull();
    expect(dateNormalized.apply(review({ date: null }))).toBeNull();
  });
});

describe('junk_comment', () => {
  it.each([[''], ['   '], ['!!!'], ['...?'], ['12345'], ['N/A'], ['none'], ['No comment'], ['asdfghjkl'], ['test']])(
    '%j is junk',
    (comment) => {
      expect(isJunkComment(comment)).toBe(true);
    },
  );

  it.each([['ok'], ['good'], ['nice'], ['Great movie!'], ['10/10 would watch again'], [null]])('%j is kept', (comment) => {
    expect(isJunkComment(comment)).toBe(false);
  });

  it('drops only the comment when the rating is valid, and the review when there is none', async () => {
    const rated = review({ comment: 'asdf', rating: 4 });
    const unrated = review({ comment: '???', rating: null });
    const real = review({ comment: 'Loved it', rating: null });
    const { db, writes } = fakeDb();
    const audit = auditLog(db);

    const { reviews, changes } = await cleanJunkComments(db, [rated, unrated, real], audit);

    expect(changes).toBe(2);
    expect(reviews).toEqual([rated, real]);
    expect(rated.comment).toBeNull();
    expect(writes.get('reviews')).toEqual([
      { updateOne: { filter: { _id: rated._id }, update: { $set: { comment: null } } } },
      { deleteOne: { filter: { _id: unrated._id } } },
    ]);
    expect(audit.counts.get('junk_comment')).toBe(2);
  });
});

describe('duplicate_vote_resolved', () => {
  it('keeps the newest vote of a user on a movie and ignores anonymous reviews', async () => {
    const movieId = new ObjectId();
    const old = review({ movie_id: movieId, user_id: 'usr_0007', date: new Date('2019-01-01') });
    const newest = review({ movie_id: movieId, user_id: 'usr_0007', date: new Date('2021-01-01') });
    const undated = review({ movie_id: movieId, user_id: 'usr_0007', date: null });
    const anonymousA = review({ movie_id: movieId, user_id: null });
    const anonymousB = review({ movie_id: movieId, user_id: null });
    const { db, writes } = fakeDb();

    const { reviews, changes } = await resolveDuplicateVotes(db, [old, newest, undated, anonymousA, anonymousB], auditLog(db));

    expect(changes).toBe(2);
    expect(reviews).toEqual([newest, anonymousA, anonymousB]);
    expect(writes.get('reviews')).toEqual([
      { deleteOne: { filter: { _id: old._id } } },
      { deleteOne: { filter: { _id: undated._id } } },
    ]);
  });
});

import type { Channel, ConsumeMessage } from 'amqplib';
import { ObjectId, type Db } from 'mongodb';
import { describe, expect, it, vi } from 'vitest';
import { handle } from '../src/consumer.js';
import { InvalidMessageError, parseNewReview } from '../src/message.js';
import { persistReview } from '../src/persist.js';

const MOVIE_ID = '573a1397f29313caabce612d';

function envelope(changes: Record<string, unknown> = {}, payload: Record<string, unknown> = {}) {
  return {
    id: 'b1946ac9-2a0e-4c6b-9a1e-0f1f3c3c2d11',
    type: 'review.nueva',
    version: 1,
    occurredAt: '2026-12-07T15:00:00.000Z',
    payload: { movie_id: MOVIE_ID, user_id: 'usr_0042', rating: 4, comment: '  Muy buena.  ', ...payload },
    ...changes,
  };
}

const body = (value: unknown) => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value));

/** Db where the movie exists unless `movieExists` is false; records the reviews upsert. */
function fakeDb({ movieExists = true, previousName = null as string | null, upserted = true } = {}) {
  const updateOne = vi.fn(async () => ({ upsertedCount: upserted ? 1 : 0 }));
  const db = {
    collection: (name: string) => ({
      findOne: async () => {
        if (name === 'movies') return movieExists ? { _id: new ObjectId(MOVIE_ID) } : null;
        return previousName ? { user_name: previousName } : null;
      },
      updateOne,
    }),
  } as unknown as Db;
  return { db, updateOne };
}

describe('parseNewReview', () => {
  it('reads a valid message and trims the comment', () => {
    expect(parseNewReview(body(envelope()))).toEqual({
      id: 'b1946ac9-2a0e-4c6b-9a1e-0f1f3c3c2d11',
      occurredAt: new Date('2026-12-07T15:00:00.000Z'),
      movieId: MOVIE_ID,
      userId: 'usr_0042',
      rating: 4,
      comment: 'Muy buena.',
    });
  });

  it.each([
    ['not JSON', '{"id":'],
    ['an array', []],
    ['no id', envelope({ id: '' })],
    ['another type', envelope({ type: 'review.borrada' })],
    ['another version', envelope({ version: 2 })],
    ['a bad occurredAt', envelope({ occurredAt: 'ayer' })],
    ['no payload', envelope({ payload: null })],
    ['a bad movie_id', envelope({}, { movie_id: 'abc' })],
    ['an anonymous user', envelope({}, { user_id: null })],
    ['a user outside the universe', envelope({}, { user_id: 'usr_2001' })],
    ['rating 0', envelope({}, { rating: 0 })],
    ['rating 3.5', envelope({}, { rating: 3.5 })],
    ['an empty comment', envelope({}, { comment: '   ' })],
    ['a comment over 2000 characters', envelope({}, { comment: 'x'.repeat(2001) })],
  ])('rejects %s', (_case, value) => {
    expect(() => parseNewReview(body(value))).toThrow(InvalidMessageError);
  });
});

describe('persistReview', () => {
  it('upserts by { movie_id, user_id } with createdAt and the known user name', async () => {
    const { db, updateOne } = fakeDb({ previousName: 'Ana' });
    const before = Date.now();

    expect(await persistReview(db, parseNewReview(body(envelope())))).toBe('inserted');

    const [filter, update, options] = updateOne.mock.calls[0] as unknown as [
      Record<string, unknown>,
      { $set: Record<string, unknown> },
      Record<string, unknown>,
    ];
    expect(filter).toEqual({ movie_id: new ObjectId(MOVIE_ID), user_id: 'usr_0042' });
    expect(options).toEqual({ upsert: true });
    expect(update.$set).toMatchObject({
      user_name: 'Ana',
      rating: 4,
      comment: 'Muy buena.',
      date: new Date('2026-12-07T15:00:00.000Z'),
      rating_imputed: false,
    });
    expect((update.$set.createdAt as Date).getTime()).toBeGreaterThanOrEqual(before);
  });

  it('reports a replaced vote and leaves user_name null for a user without one', async () => {
    const { db, updateOne } = fakeDb({ upserted: false });
    expect(await persistReview(db, parseNewReview(body(envelope())))).toBe('replaced');
    expect((updateOne.mock.calls[0] as unknown as [unknown, { $set: { user_name: unknown } }])[1].$set.user_name).toBeNull();
  });

  it('treats a movie that does not exist as an invalid message', async () => {
    const { db, updateOne } = fakeDb({ movieExists: false });
    await expect(persistReview(db, parseNewReview(body(envelope())))).rejects.toBeInstanceOf(InvalidMessageError);
    expect(updateOne).not.toHaveBeenCalled();
  });
});

describe('handle', () => {
  function channel() {
    return { ack: vi.fn(), nack: vi.fn() };
  }
  const message = (value: unknown) => ({ content: body(value), properties: { messageId: 'm-1' } }) as unknown as ConsumeMessage;

  it('acks after writing a valid review', async () => {
    const ch = channel();
    const { db, updateOne } = fakeDb();
    await handle(ch as unknown as Channel, db, message(envelope()));
    expect(updateOne).toHaveBeenCalledOnce();
    expect(ch.ack).toHaveBeenCalledOnce();
    expect(ch.nack).not.toHaveBeenCalled();
  });

  it.each([
    ['an invalid message', envelope({}, { rating: 9 }), true],
    ['a review of a movie that does not exist', envelope(), false],
  ])('sends %s to the DLQ without requeueing', async (_case, value, movieExists) => {
    const ch = channel();
    const msg = message(value);
    const { db, updateOne } = fakeDb({ movieExists });
    await handle(ch as unknown as Channel, db, msg);
    expect(updateOne).not.toHaveBeenCalled();
    expect(ch.ack).not.toHaveBeenCalled();
    expect(ch.nack).toHaveBeenCalledWith(msg, false, false);
  });
});

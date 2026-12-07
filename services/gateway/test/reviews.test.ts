import Fastify from 'fastify';
import type { Db } from 'mongodb';
import { describe, expect, it, vi } from 'vitest';
import { BrokerUnavailableError, type NewReviewPayload } from '../src/rabbitmq.js';
import { reviewRoutes } from '../src/reviews.js';

const MOVIE_ID = '573a1397f29313caabce612d';
const valid = { movieId: MOVIE_ID, userId: 'usr_0042', rating: 4, comment: '  Muy buena.  ' };

/** Db whose system_state has `phase` and whose movies collection holds MOVIE_ID only when `movieExists`. */
function fakeDb(phase: string, movieExists = true): Db {
  return {
    collection: (name: string) => ({
      findOne: async () => {
        if (name === 'system_state') return { _id: 'global', phase };
        return movieExists ? { _id: MOVIE_ID } : null;
      },
    }),
  } as unknown as Db;
}

async function post(
  body: unknown,
  { db = fakeDb('listo'), publish = vi.fn(async () => 'message-id') as ((payload: NewReviewPayload) => Promise<string>) | null } = {},
) {
  const app = Fastify();
  await app.register(reviewRoutes, { getDb: () => db, getPublisher: () => publish });
  const response = await app.inject({ method: 'POST', url: '/api/reviews', payload: body as object });
  return { status: response.statusCode, body: response.json(), publish };
}

describe('POST /api/reviews', () => {
  it('publishes a valid review with the comment trimmed and answers 202', async () => {
    const { status, body, publish } = await post(valid);
    expect(status).toBe(202);
    expect(body).toEqual({ id: 'message-id' });
    expect(publish).toHaveBeenCalledWith({ movie_id: MOVIE_ID, user_id: 'usr_0042', rating: 4, comment: 'Muy buena.' });
  });

  it.each([
    [{ rating: 0 }, 'La calificación'],
    [{ rating: 6 }, 'La calificación'],
    [{ rating: 3.5 }, 'La calificación'],
    [{ rating: '4' }, 'La calificación'],
    [{ comment: '   ' }, 'El comentario no puede estar vacío'],
    [{ comment: 'x'.repeat(2001) }, 'no puede superar los 2000'],
    [{ userId: 'usr_0000' }, 'El usuario no existe'],
    [{ userId: 'usr_2001' }, 'El usuario no existe'],
    [{ movieId: 'not-an-id' }, 'La película no existe'],
  ])('rejects %j with 400', async (change, message) => {
    const { status, body, publish } = await post({ ...valid, ...change });
    expect(status).toBe(400);
    expect(body.error).toBe('invalid_review');
    expect(body.message).toContain(message);
    expect(publish).not.toHaveBeenCalled();
  });

  it('rejects a well-formed id of a movie that does not exist with 400', async () => {
    const { status, body } = await post(valid, { db: fakeDb('listo', false) });
    expect(status).toBe(400);
    expect(body.message).toBe('La película no existe.');
  });

  it.each([['iniciando'], ['curando'], ['indexando']])('answers 503 while the phase is %s', async (phase) => {
    const { status, body, publish } = await post(valid, { db: fakeDb(phase) });
    expect(status).toBe(503);
    expect(body).toMatchObject({ error: 'not_ready', phase });
    expect(publish).not.toHaveBeenCalled();
  });

  it('answers 503 before connecting to RabbitMQ', async () => {
    const { status, body } = await post(valid, { publish: null });
    expect(status).toBe(503);
    expect(body.error).toBe('broker_unavailable');
  });

  it('answers 503 when the broker does not confirm the message', async () => {
    const publish = vi.fn(async (): Promise<string> => {
      throw new BrokerUnavailableError('no confirm');
    });
    const { status, body } = await post(valid, { publish });
    expect(status).toBe(503);
    expect(body.error).toBe('broker_unavailable');
  });
});

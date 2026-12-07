import Fastify from 'fastify';
import { ObjectId, type Db } from 'mongodb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { recommendationRoutes } from '../src/recommendations.js';

const RECOMMENDED = '573a1396f29313caabce4a9a';
const LIKED = '573a139af29313caabcef0ad';
const TITLES: Record<string, string> = { [RECOMMENDED]: 'The Godfather', [LIKED]: 'Casino' };

/** Db in phase "listo" whose movies collection answers the `$in` lookup with the known titles. */
const db = {
  collection: (name: string) =>
    name === 'system_state'
      ? { findOne: async () => ({ _id: 'global', phase: 'listo' }) }
      : {
          find: (filter: { _id: { $in: ObjectId[] } }) => ({
            toArray: async () =>
              filter._id.$in
                .map((id) => id.toHexString())
                .filter((id) => id in TITLES)
                .map((id) => ({ _id: new ObjectId(id), title: TITLES[id], year: 1972, genres: [], imdb: { rating: 9.2 } })),
          }),
        },
} as unknown as Db;

async function recommendationsWith(reason: object) {
  vi.stubGlobal('fetch', async () => Response.json([{ movieId: RECOMMENDED, score: 0.7, reason }]));
  const app = Fastify();
  await app.register(recommendationRoutes, { getDb: () => db, recommenderUrl: 'http://recomendador:8000' });
  const response = await app.inject({ method: 'GET', url: '/api/recommendations/user/usr_0001' });
  return response.json()[0].reason;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('GET /api/recommendations/user/:userId', () => {
  it.each([
    [{ type: 'porque_te_gusto', movieId: LIKED }],
    [{ type: 'mismo_director', movieId: LIKED, director: 'Martin Scorsese' }],
    [{ type: 'mismo_actor', movieId: LIKED, actor: 'Robert De Niro' }],
    [{ type: 'joya_poco_vista', movieId: LIKED }],
  ])('adds the title of the liked movie to a %o reason', async (reason) => {
    expect(await recommendationsWith(reason)).toEqual({ ...reason, title: 'Casino' });
  });

  it.each([[{ type: 'gustos_parecidos' }], [{ type: 'popular' }]])('passes a %o reason through', async (reason) => {
    expect(await recommendationsWith(reason)).toEqual(reason);
  });

  it('leaves the title null when the liked movie no longer exists', async () => {
    const reason = { type: 'mismo_actor', movieId: '573a139af29313caabcef0ff', actor: 'Robert De Niro' };
    expect(await recommendationsWith(reason)).toEqual({ ...reason, title: null });
  });
});

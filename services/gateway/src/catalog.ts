import type { FastifyPluginAsync } from 'fastify';
import { ObjectId, type Db, type Filter } from 'mongodb';
import type { MovieSearch } from './search.js';
import { readSystemState } from './system-state.js';

// Read endpoints of the catalog. They work in any phase: the catalog can be browsed during a
// cold start (the data is simply not clean yet). Shapes in docs/contratos.md.

const MAX_PAGE_SIZE = 50;
const MAX_USERS = 50;
const USER_ID = /^usr_(\d{4})$/;
const USER_COUNT = 2000;

export function isUserInUniverse(userId: string): boolean {
  const match = USER_ID.exec(userId);
  if (!match) return false;
  const n = Number(match[1]);
  return n >= 1 && n <= USER_COUNT;
}

interface MovieDoc {
  _id: ObjectId;
  title?: string;
  genres?: string[];
}

interface ReviewDoc {
  _id: ObjectId;
  movie_id: ObjectId;
  user_id: string | null;
}

export interface UserSummary {
  user_id: string;
  user_name: string | null;
  reviews: number;
}

const paging = {
  page: { type: 'integer', minimum: 1, default: 1 },
  pageSize: { type: 'integer', minimum: 1, maximum: MAX_PAGE_SIZE, default: 24 },
} as const;

function parseObjectId(id: string): ObjectId | null {
  return /^[0-9a-f]{24}$/i.test(id) ? new ObjectId(id) : null;
}

/**
 * Memoizes a Mongo read once the phase is "listo": before that the data is still being
 * cleaned, so every call recomputes it.
 */
function cachedWhenReady<T>(load: (db: Db) => Promise<T>) {
  let cached: T | null = null;
  return async (db: Db): Promise<T> => {
    if (cached !== null) return cached;
    const [value, state] = await Promise.all([load(db), readSystemState(db)]);
    if (state.phase === 'listo') cached = value;
    return value;
  };
}

export const catalogRoutes: FastifyPluginAsync<{ getDb: () => Db | null; movieSearch: MovieSearch }> = async (
  app,
  { getDb, movieSearch },
) => {
  app.addHook('onRequest', async (_request, reply) => {
    if (!getDb()) {
      return reply.code(503).send({ error: 'mongo_unavailable' });
    }
  });
  const db = () => getDb() as Db;

  const genres = cachedWhenReady(async (database) =>
    ((await database.collection<MovieDoc>('movies').distinct('genres')) as unknown[])
      .filter((genre): genre is string => typeof genre === 'string' && genre !== '')
      .sort((a, b) => a.localeCompare(b)),
  );

  // One aggregation over the reviews of identified users; filtered in memory per request.
  const users = cachedWhenReady(async (database) => {
    const rows = await database
      .collection<ReviewDoc>('reviews')
      .aggregate<{ _id: string; user_name: string | null; reviews: number }>([
        { $match: { user_id: { $type: 'string' } } },
        { $group: { _id: '$user_id', user_name: { $max: '$user_name' }, reviews: { $sum: 1 } } },
        { $sort: { _id: 1 } },
      ])
      .toArray();
    return rows
      .filter((row) => isUserInUniverse(row._id))
      .map((row): UserSummary => ({ user_id: row._id, user_name: row.user_name, reviews: row.reviews }));
  });

  app.get<{ Querystring: { search?: string; genre?: string; page: number; pageSize: number } }>(
    '/api/movies',
    {
      schema: {
        querystring: {
          type: 'object',
          properties: {
            search: { type: 'string', maxLength: 200 },
            genre: { type: 'string', maxLength: 100 },
            ...paging,
          },
          additionalProperties: false,
        },
      },
    },
    async (request) => {
      const { search, genre, page, pageSize } = request.query;
      const text = search?.trim();
      // Text search (title, people, genre, year) with relevance order runs on the in-memory index.
      if (text) return movieSearch.search(text, genre, page, pageSize);
      const filter: Filter<MovieDoc> = {};
      if (genre) filter.genres = genre;
      const movies = db().collection<MovieDoc>('movies');
      const [items, total] = await Promise.all([
        movies
          .find(filter, { projection: { title: 1, year: 1, poster: 1, genres: 1, 'imdb.rating': 1 } })
          // Most voted first: the catalog opens with well-known movies instead of alphabetical noise.
          .sort({ 'imdb.votes': -1, _id: 1 })
          .skip((page - 1) * pageSize)
          .limit(pageSize)
          .toArray(),
        movies.countDocuments(filter),
      ]);
      return { items, total, page, pageSize };
    },
  );

  app.get('/api/genres', async () => genres(db()));

  app.get<{ Params: { id: string } }>('/api/movies/:id', async (request, reply) => {
    const id = parseObjectId(request.params.id);
    if (!id) return reply.code(400).send({ error: 'invalid_id', message: 'El id de la película no es válido.' });
    const movie = await db().collection<MovieDoc>('movies').findOne({ _id: id });
    if (!movie) return reply.code(404).send({ error: 'not_found', message: 'La película no existe.' });
    return movie;
  });

  app.get<{ Params: { id: string }; Querystring: { page: number; pageSize: number } }>(
    '/api/movies/:id/reviews',
    { schema: { querystring: { type: 'object', properties: paging, additionalProperties: false } } },
    async (request, reply) => {
      const id = parseObjectId(request.params.id);
      if (!id) return reply.code(400).send({ error: 'invalid_id', message: 'El id de la película no es válido.' });
      const { page, pageSize } = request.query;
      const reviews = db().collection<ReviewDoc>('reviews');
      const [items, total] = await Promise.all([
        reviews
          .find(
            { movie_id: id },
            {
              projection: {
                user_id: 1,
                user_name: 1,
                rating: 1,
                rating_imputed: 1,
                anonymous: 1,
                comment: 1,
                date: 1,
                createdAt: 1,
              },
            },
          )
          // Reviews sent through the platform (createdAt) first, then the dataset's by date;
          // null dates sort last in a descending sort.
          .sort({ createdAt: -1, date: -1, _id: -1 })
          .skip((page - 1) * pageSize)
          .limit(pageSize)
          .toArray(),
        reviews.countDocuments({ movie_id: id }),
      ]);
      return { items, total, page, pageSize };
    },
  );

  app.get<{ Querystring: { search?: string } }>(
    '/api/users',
    {
      schema: {
        querystring: {
          type: 'object',
          properties: { search: { type: 'string', maxLength: 100 } },
          additionalProperties: false,
        },
      },
    },
    async (request) => {
      const all = await users(db());
      const text = request.query.search?.trim().toLowerCase();
      const matches = text
        ? all.filter((u) => u.user_id.includes(text) || (u.user_name ?? '').toLowerCase().includes(text))
        : all;
      return matches.slice(0, MAX_USERS);
    },
  );
};

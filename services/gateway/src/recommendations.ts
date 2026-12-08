import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { ObjectId, type Db } from 'mongodb';
import { callRecommender } from './recommender.js';
import { readSystemState, UNKNOWN_STATE } from './system-state.js';

// Shapes of the recommender responses and of the enriched items (docs/contratos.md).
type Reason =
  | { type: 'porque_te_gusto'; movieId: string }
  | { type: 'mismo_director'; movieId: string; director: string }
  | { type: 'mismo_actor'; movieId: string; actor: string }
  | { type: 'joya_poco_vista' | 'gustos_parecidos' | 'popular' };

// The reasons that refer to a liked movie also carry its title.
type EnrichedReason =
  | Exclude<Reason, { movieId: string }>
  | (Extract<Reason, { movieId: string }> & { title: string | null });

interface RecommenderItem {
  movieId: string;
  score: number;
  reason?: Reason;
}

interface MovieCard {
  title: string | null;
  poster: string | null;
  year: number | null;
  genres: string[];
  imdb: { rating: number | null };
}

type EnrichedItem = MovieCard & {
  movieId: string;
  score: number;
  reason?: EnrichedReason;
};

interface MovieDoc {
  _id: ObjectId;
  title?: string;
  poster?: string;
  year?: number | null;
  genres?: string[];
  imdb?: { rating?: number | null };
}

const MAX_RECOMMENDATIONS = 20;
const MAX_SIMILAR = 20;
const DEFAULT_SIMILAR = 12;

const limitQuery = (maximum: number, fallback: number) => ({
  type: 'object',
  properties: { limit: { type: 'integer', minimum: 1, maximum, default: fallback } },
  additionalProperties: false,
});

function toCard(doc: MovieDoc | undefined): MovieCard | null {
  if (!doc) {
    return null;
  }
  return {
    title: doc.title ?? null,
    poster: doc.poster ?? null,
    year: doc.year ?? null,
    genres: doc.genres ?? [],
    imdb: { rating: doc.imdb?.rating ?? null },
  };
}

/** One `$in` query for the items and the movies their reasons refer to. Unknown ids are dropped. */
async function enrich(db: Db, items: RecommenderItem[]): Promise<EnrichedItem[]> {
  const ids = new Set<string>();
  for (const item of items) {
    ids.add(item.movieId);
    if (item.reason && 'movieId' in item.reason) {
      ids.add(item.reason.movieId);
    }
  }
  const docs = await db
    .collection<MovieDoc>('movies')
    .find(
      { _id: { $in: [...ids].filter((id) => ObjectId.isValid(id)).map((id) => new ObjectId(id)) } },
      { projection: { title: 1, poster: 1, year: 1, genres: 1, 'imdb.rating': 1 } },
    )
    .toArray();
  const byId = new Map(docs.map((doc) => [doc._id.toHexString(), doc]));

  const enriched: EnrichedItem[] = [];
  for (const item of items) {
    const card = toCard(byId.get(item.movieId));
    if (!card) {
      continue;
    }
    const { reason } = item;
    enriched.push({
      movieId: item.movieId,
      score: item.score,
      ...card,
      ...(reason && {
        reason:
          'movieId' in reason ? { ...reason, title: byId.get(reason.movieId)?.title ?? null } : reason,
      }),
    });
  }
  return enriched;
}

function appendTiming(reply: FastifyReply, metric: string, startedAt: number) {
  const entry = `${metric};dur=${(performance.now() - startedAt).toFixed(1)}`;
  const current = reply.getHeader('Server-Timing');
  reply.header('Server-Timing', current ? `${String(current)}, ${entry}` : entry);
}

export const recommendationRoutes: FastifyPluginAsync<{ getDb: () => Db | null; recommenderUrl: string }> = async (
  app,
  { getDb, recommenderUrl },
) => {
  // Total time of the request as seen by the gateway (recommender + Mongo + serialization).
  app.addHook('onSend', async (_request, reply, payload) => {
    const total = `total;dur=${reply.elapsedTime.toFixed(1)}`;
    const current = reply.getHeader('Server-Timing');
    reply.header('Server-Timing', current ? `${String(current)}, ${total}` : total);
    return payload;
  });

  async function serve(path: string, notFound: string, reply: FastifyReply) {
    const db = getDb();
    const { phase } = db ? await readSystemState(db).catch(() => UNKNOWN_STATE) : UNKNOWN_STATE;
    if (!db || phase !== 'listo') {
      return reply.code(503).send({
        error: 'not_ready',
        message: 'Las recomendaciones todavía no están disponibles: el sistema se está preparando.',
        phase,
      });
    }

    let startedAt = performance.now();
    const result = await callRecommender(recommenderUrl, path, reply.log);
    appendTiming(reply, 'recommender', startedAt);
    if (!result.ok) {
      return reply.code(503).send({
        error: 'recommender_unavailable',
        message: 'El motor de recomendaciones no está disponible en este momento. Probá de nuevo en unos segundos.',
      });
    }
    if (result.status === 404) {
      return reply.code(404).send({ error: 'not_found', message: notFound });
    }

    startedAt = performance.now();
    try {
      const items = await enrich(db, result.body as RecommenderItem[]);
      appendTiming(reply, 'mongo', startedAt);
      return items;
    } catch (err) {
      reply.log.warn({ err }, 'Movie lookup failed');
      return reply.code(503).send({ error: 'mongo_unavailable' });
    }
  }

  app.get<{ Params: { userId: string }; Querystring: { limit: number } }>(
    '/api/recommendations/user/:userId',
    { schema: { querystring: limitQuery(MAX_RECOMMENDATIONS, MAX_RECOMMENDATIONS) } },
    (request, reply) =>
      serve(
        `/recommendations/user/${encodeURIComponent(request.params.userId)}?limit=${request.query.limit}`,
        'El usuario no existe.',
        reply,
      ),
  );

  app.get<{ Params: { id: string }; Querystring: { limit: number } }>(
    '/api/movies/:id/similar',
    { schema: { querystring: limitQuery(MAX_SIMILAR, DEFAULT_SIMILAR) } },
    (request, reply) =>
      serve(
        `/similar/${encodeURIComponent(request.params.id)}?limit=${request.query.limit}`,
        'La película no existe.',
        reply,
      ),
  );
};

import type { FastifyPluginAsync } from 'fastify';
import { ObjectId, type Db } from 'mongodb';

const LANGS = ['es', 'pt', 'fr', 'it'];
const MAX_KEYS = 25;
// Above asistente-ia's own budget for one LLM call (50 s), below Nginx's 60 s proxy timeout.
const REQUEST_TIMEOUT_MS = 55_000;
const KEY_PATTERN = /^(movie:[0-9a-f]{24}:(plot|fullplot)|review:[0-9a-f]{24}:comment)$/;

interface SourceItem {
  key: string;
  text: string;
}

interface TranslateBody {
  lang: string;
  keys: string[];
}

const translateBody = {
  type: 'object',
  required: ['lang', 'keys'],
  additionalProperties: false,
  properties: {
    lang: { type: 'string', enum: LANGS },
    keys: {
      type: 'array',
      minItems: 1,
      maxItems: MAX_KEYS,
      items: { type: 'string', pattern: KEY_PATTERN.source },
    },
  },
};

/**
 * Reads the texts from Mongo instead of accepting them from the client, so the LLM quota only
 * ever translates catalog content. Keys without text (empty field, deleted review) are skipped.
 */
async function loadTexts(db: Db, keys: string[]): Promise<SourceItem[]> {
  const movieIds = new Set<string>();
  const reviewIds = new Set<string>();
  for (const key of keys) {
    const [kind, id] = key.split(':');
    (kind === 'movie' ? movieIds : reviewIds).add(id!);
  }
  const toIds = (ids: Set<string>) => [...ids].map((id) => new ObjectId(id));
  const [movies, reviews] = await Promise.all([
    movieIds.size
      ? db.collection('movies').find({ _id: { $in: toIds(movieIds) } }, { projection: { plot: 1, fullplot: 1 } }).toArray()
      : [],
    reviewIds.size
      ? db.collection('reviews').find({ _id: { $in: toIds(reviewIds) } }, { projection: { comment: 1 } }).toArray()
      : [],
  ]);
  const texts = new Map<string, unknown>();
  for (const movie of movies) {
    texts.set(`movie:${movie._id.toHexString()}:plot`, movie.plot);
    texts.set(`movie:${movie._id.toHexString()}:fullplot`, movie.fullplot);
  }
  for (const review of reviews) texts.set(`review:${review._id.toHexString()}:comment`, review.comment);

  return [...new Set(keys)].flatMap((key) => {
    const text = texts.get(key);
    return typeof text === 'string' && text.trim() ? [{ key, text }] : [];
  });
}

const unavailable = {
  error: 'translation_unavailable',
  reason: 'service_unavailable',
  message: 'La traducción no está disponible en este momento.',
};

/** POST /api/translate: works in any phase; asistente-ia answers from its cache or the LLM. */
export const translateRoutes: FastifyPluginAsync<{ getDb: () => Db | null; assistantUrl: string }> = async (
  app,
  { getDb, assistantUrl },
) => {
  app.post<{ Body: TranslateBody }>('/api/translate', { schema: { body: translateBody } }, async (request, reply) => {
    const db = getDb();
    if (!db) return reply.code(503).send({ error: 'mongo_unavailable' });
    let items: SourceItem[];
    try {
      items = await loadTexts(db, request.body.keys);
    } catch (err) {
      request.log.warn({ err }, 'Text lookup failed');
      return reply.code(503).send({ error: 'mongo_unavailable' });
    }
    if (items.length === 0) return { items: [] };

    let response: Response;
    try {
      response = await fetch(`${assistantUrl}/translate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lang: request.body.lang, items }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      request.log.warn({ err }, 'asistente-ia request failed');
      return reply.code(503).send(unavailable);
    }
    const body: unknown = await response.json().catch(() => null);
    // asistente-ia's 503 carries the reason (no key, quota, LLM down); anything else unexpected is ours.
    if (response.status === 503 && body) return reply.code(503).send(body);
    if (!response.ok || !body) {
      request.log.warn({ status: response.status }, 'asistente-ia answered with an error');
      return reply.code(503).send(unavailable);
    }
    return body;
  });
};

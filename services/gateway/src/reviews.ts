import type { FastifyPluginAsync } from 'fastify';
import { ObjectId, type Db } from 'mongodb';
import { isUserInUniverse } from './catalog.js';
import { BrokerUnavailableError, type NewReviewPayload } from './rabbitmq.js';
import { readSystemState, UNKNOWN_STATE } from './system-state.js';

const MAX_COMMENT = 2000;

interface ReviewBody {
  movieId?: unknown;
  userId?: unknown;
  rating?: unknown;
  comment?: unknown;
}

export interface ReviewRoutesOptions {
  getDb: () => Db | null;
  /** null while the gateway has not connected to RabbitMQ yet. */
  getPublisher: () => ((payload: NewReviewPayload) => Promise<string>) | null;
}

/** Returns the reason the review is invalid (shown to the user), or null. Does not touch Mongo. */
function validate(body: ReviewBody): string | null {
  if (typeof body.rating !== 'number' || !Number.isInteger(body.rating) || body.rating < 1 || body.rating > 5) {
    return 'La calificación tiene que ser un número entero entre 1 y 5.';
  }
  if (typeof body.comment !== 'string' || body.comment.trim().length === 0) {
    return 'El comentario no puede estar vacío.';
  }
  if (body.comment.trim().length > MAX_COMMENT) {
    return `El comentario no puede superar los ${MAX_COMMENT} caracteres.`;
  }
  if (typeof body.userId !== 'string' || !isUserInUniverse(body.userId)) {
    return 'El usuario no existe.';
  }
  if (typeof body.movieId !== 'string' || !/^[0-9a-f]{24}$/i.test(body.movieId)) {
    return 'La película no existe.';
  }
  return null;
}

/**
 * POST /api/reviews: validates and publishes `review.nueva`; the ingesta-worker persists it.
 * The gateway never writes reviews to Mongo.
 */
export const reviewRoutes: FastifyPluginAsync<ReviewRoutesOptions> = async (app, { getDb, getPublisher }) => {
  app.post<{ Body: ReviewBody }>(
    '/api/reviews',
    { schema: { body: { type: 'object' } } },
    async (request, reply) => {
      const db = getDb();
      const { phase } = db ? await readSystemState(db).catch(() => UNKNOWN_STATE) : UNKNOWN_STATE;
      if (!db || phase !== 'listo') {
        return reply.code(503).send({
          error: 'not_ready',
          message: 'Todavía no se pueden enviar reseñas: el sistema se está preparando.',
          phase,
        });
      }

      const body = request.body;
      const invalid = validate(body);
      if (invalid) return reply.code(400).send({ error: 'invalid_review', message: invalid });
      const movieId = body.movieId as string;
      const movie = await db.collection('movies').findOne({ _id: new ObjectId(movieId) }, { projection: { _id: 1 } });
      if (!movie) return reply.code(400).send({ error: 'invalid_review', message: 'La película no existe.' });

      const publish = getPublisher();
      const unavailable = {
        error: 'broker_unavailable',
        message: 'No pudimos recibir tu reseña en este momento. Probá de nuevo en unos segundos.',
      };
      if (!publish) return reply.code(503).send(unavailable);
      try {
        const id = await publish({
          movie_id: movieId,
          user_id: body.userId as string,
          rating: body.rating as number,
          comment: (body.comment as string).trim(),
        });
        request.log.info({ messageId: id, movieId, userId: body.userId }, 'Review published');
        return reply.code(202).send({ id });
      } catch (err) {
        if (!(err instanceof BrokerUnavailableError)) throw err;
        request.log.warn({ err }, 'Review could not be published');
        return reply.code(503).send(unavailable);
      }
    },
  );
};

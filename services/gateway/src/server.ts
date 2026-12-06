import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import type { Db } from 'mongodb';
import { auditRoutes } from './audit.js';
import { config } from './config.js';
import { logger } from './logger.js';
import { isMongoUp } from './mongo.js';
import { callRecommender } from './recommender.js';
import { readSystemState, UNKNOWN_STATE, type SystemState } from './system-state.js';

export interface ServerDeps {
  getDb: () => Db | null;
  isRabbitConnected: () => boolean;
}

interface StatusResponse extends SystemState {
  mongo: boolean;
  rabbitmq: boolean;
  counts: { movies: number | null; reviews: number | null };
}

export function buildServer(deps: ServerDeps) {
  const app = Fastify({ loggerInstance: logger });

  // Polled by the Docker healthcheck: keep it out of the info-level request log.
  app.get('/health', { logLevel: 'warn' }, async () => ({ status: 'ok' }));

  app.get('/api/status', async (): Promise<StatusResponse> => {
    const db = deps.getDb();
    const rabbitmq = deps.isRabbitConnected();
    if (!db || !(await isMongoUp(db))) {
      return { mongo: false, rabbitmq, counts: { movies: null, reviews: null }, ...UNKNOWN_STATE };
    }
    const [movies, reviews, state] = await Promise.all([
      db.collection('movies').countDocuments(),
      db.collection('reviews').countDocuments(),
      readSystemState(db),
    ]);
    return { mongo: true, rabbitmq, counts: { movies, reviews }, ...state };
  });

  async function proxyToRecommender(path: string, request: FastifyRequest, reply: FastifyReply) {
    const db = deps.getDb();
    const { phase } = db ? await readSystemState(db).catch(() => UNKNOWN_STATE) : UNKNOWN_STATE;
    if (phase !== 'listo') {
      return reply.code(503).send({
        error: 'not_ready',
        message: 'Las recomendaciones todavía no están disponibles: el sistema se está preparando.',
        phase,
      });
    }
    const result = await callRecommender(config.recommenderUrl, path, request.log);
    if (!result.ok) {
      return reply.code(503).send({
        error: 'recommender_unavailable',
        message: 'El motor de recomendaciones no está disponible en este momento. Probá de nuevo en unos segundos.',
      });
    }
    return reply.code(result.status).send(result.body);
  }

  void app.register(auditRoutes, { getDb: deps.getDb });

  app.get<{ Params: { userId: string } }>('/api/recommendations/user/:userId', (request, reply) =>
    proxyToRecommender(`/recommendations/user/${encodeURIComponent(request.params.userId)}`, request, reply),
  );

  app.get<{ Params: { id: string } }>('/api/movies/:id/similar', (request, reply) =>
    proxyToRecommender(`/similar/${encodeURIComponent(request.params.id)}`, request, reply),
  );

  return app;
}

import Fastify from 'fastify';
import type { Db } from 'mongodb';
import { logger } from './logger.js';
import { isMongoUp } from './mongo.js';

export interface ServerDeps {
  getDb: () => Db | null;
  isRabbitConnected: () => boolean;
}

interface StatusResponse {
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
      return { mongo: false, rabbitmq, counts: { movies: null, reviews: null } };
    }
    const [movies, reviews] = await Promise.all([
      db.collection('movies').countDocuments(),
      db.collection('reviews').countDocuments(),
    ]);
    return { mongo: true, rabbitmq, counts: { movies, reviews } };
  });

  return app;
}

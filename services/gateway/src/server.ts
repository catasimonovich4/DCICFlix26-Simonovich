import Fastify from 'fastify';
import type { Db } from 'mongodb';
import { auditRoutes } from './audit.js';
import { catalogRoutes, loadUsers } from './catalog.js';
import { chatRoutes } from './chat.js';
import { config } from './config.js';
import { logger } from './logger.js';
import { isMongoUp } from './mongo.js';
import type { NewReviewPayload } from './rabbitmq.js';
import { RateLimiter } from './rate-limit.js';
import { recommendationRoutes } from './recommendations.js';
import { reviewRoutes } from './reviews.js';
import type { MovieSearch } from './search.js';
import { readSystemState, UNKNOWN_STATE, type SystemState } from './system-state.js';
import { translateRoutes } from './translate.js';

interface ServerDeps {
  getDb: () => Db | null;
  isRabbitConnected: () => boolean;
  getPublisher: () => ((payload: NewReviewPayload) => Promise<string>) | null;
  movieSearch: MovieSearch;
}

interface StatusResponse extends SystemState {
  mongo: boolean;
  rabbitmq: boolean;
  counts: { movies: number | null; reviews: number | null; users: number | null };
}

export function buildServer(deps: ServerDeps) {
  const app = Fastify({ loggerInstance: logger });

  // Polled by the Docker healthcheck: keep it out of the info-level request log.
  app.get('/health', { logLevel: 'warn' }, async () => ({ status: 'ok' }));

  app.get('/api/status', async (): Promise<StatusResponse> => {
    const db = deps.getDb();
    const rabbitmq = deps.isRabbitConnected();
    if (!db || !(await isMongoUp(db))) {
      return { mongo: false, rabbitmq, counts: { movies: null, reviews: null, users: null }, ...UNKNOWN_STATE };
    }
    const [movies, reviews, users, state] = await Promise.all([
      db.collection('movies').countDocuments(),
      db.collection('reviews').countDocuments(),
      loadUsers(db),
      readSystemState(db),
    ]);
    return { mongo: true, rabbitmq, counts: { movies, reviews, users: users.length }, ...state };
  });

  void app.register(catalogRoutes, { getDb: deps.getDb, movieSearch: deps.movieSearch });
  void app.register(reviewRoutes, { getDb: deps.getDb, getPublisher: deps.getPublisher });
  void app.register(auditRoutes, { getDb: deps.getDb });
  void app.register(recommendationRoutes, { getDb: deps.getDb, recommenderUrl: config.recommenderUrl });
  void app.register(translateRoutes, { getDb: deps.getDb, assistantUrl: config.assistantUrl });
  void app.register(chatRoutes, {
    getDb: deps.getDb,
    assistantUrl: config.assistantUrl,
    limiter: new RateLimiter(config.chatMaxPerMinute, 60_000),
  });

  return app;
}

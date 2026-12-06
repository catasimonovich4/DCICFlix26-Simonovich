import { config } from './config.js';
import { logger } from './logger.js';
import { connectMongo, type MongoHandle } from './mongo.js';
import { connectRabbit, type RabbitHandle } from './rabbitmq.js';
import { buildServer } from './server.js';

let mongo: MongoHandle | null = null;
let rabbit: RabbitHandle | null = null;

const app = buildServer({
  getDb: () => mongo?.db ?? null,
  isRabbitConnected: () => rabbit?.isConnected() ?? false,
  getPublisher: () => rabbit?.publishNewReview ?? null,
});

async function shutdown(signal: string): Promise<void> {
  logger.info({ signal }, 'Shutting down');
  await app.close();
  await Promise.allSettled([mongo?.client.close(), rabbit?.model.close()]);
  process.exit(0);
}

process.once('SIGTERM', (signal) => void shutdown(signal));
process.once('SIGINT', (signal) => void shutdown(signal));

// The HTTP server starts right away so /api/status can report dependencies that are still down.
await app.listen({ host: '0.0.0.0', port: config.port });

await Promise.all([
  connectMongo(config.mongoUrl, config.mongoDb).then((handle) => {
    mongo = handle;
  }),
  connectRabbit(config.rabbitmqUrl).then((handle) => {
    rabbit = handle;
  }),
]);

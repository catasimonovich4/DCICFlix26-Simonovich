import { createServer } from 'node:http';
import { config } from './config.js';
import { startConsumer, type ConsumerHandle } from './consumer.js';
import { logger } from './logger.js';
import { connectMongo, type MongoHandle } from './mongo.js';

let mongo: MongoHandle | null = null;
let consumer: ConsumerHandle | null = null;

// Docker healthcheck: healthy only while Mongo is connected and the queue is being consumed.
const health = createServer((request, response) => {
  const healthy = request.url === '/health' && mongo !== null && (consumer?.isConsuming() ?? false);
  response.writeHead(healthy ? 200 : 503, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify({ status: healthy ? 'ok' : 'starting' }));
});
health.listen(config.healthPort, '0.0.0.0');

async function shutdown(signal: string): Promise<void> {
  logger.info({ signal }, 'Shutting down');
  health.close();
  // Unacked messages go back to the queue when the channel closes: nothing is lost.
  await Promise.allSettled([consumer?.model.close(), mongo?.client.close()]);
  process.exit(0);
}

process.once('SIGTERM', (signal) => void shutdown(signal));
process.once('SIGINT', (signal) => void shutdown(signal));

// Mongo first: consuming before it is reachable would only fill the DLQ.
mongo = await connectMongo(config.mongoUrl, config.mongoDb);
consumer = await startConsumer(config.rabbitmqUrl, mongo.db, config.prefetch);

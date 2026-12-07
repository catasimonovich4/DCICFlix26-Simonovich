import { createCatalog } from './catalog.js';
import { config } from './config.js';
import { GeminiClient } from './gemini.js';
import { logger } from './logger.js';
import { connectMongo, type MongoHandle } from './mongo.js';
import { httpRecommender } from './recommender.js';
import { buildServer } from './server.js';
import { ensureIndexes, purgeUntranslated } from './translate.js';

let mongo: MongoHandle | null = null;
const client = config.llmApiKey ? new GeminiClient(config.llmApiKey, config.llmModel, config.llmMinIntervalMs) : null;
if (!client) logger.warn('LLM_API_KEY not set: only cached translations will be served and the chat is off');

const getDb = () => mongo?.db ?? null;
// /chat answers 503 before using it while Mongo is not connected.
const catalog = createCatalog(() => getDb()!);
const app = buildServer({
  getDb,
  client,
  chatModel: client,
  catalog,
  recommender: httpRecommender(config.recommenderUrl),
  model: config.llmModel,
});

async function shutdown(signal: string): Promise<void> {
  logger.info({ signal }, 'Shutting down');
  await app.close();
  await mongo?.client.close();
  process.exit(0);
}

process.once('SIGTERM', (signal) => void shutdown(signal));
process.once('SIGINT', (signal) => void shutdown(signal));

await app.listen({ host: '0.0.0.0', port: config.port });

const handle = await connectMongo(config.mongoUrl, config.mongoDb);
await ensureIndexes(handle.db);
mongo = handle;
// Builds the chat's search index in the background so the first message does not pay for it.
catalog.refresh().catch((err: unknown) => logger.warn({ err }, 'Catalog index warm-up failed'));
purgeUntranslated(handle.db).catch((err: unknown) => logger.warn({ err }, 'Translation cache check failed'));

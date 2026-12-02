import { setTimeout as sleep } from 'node:timers/promises';
import { MongoClient, type Db } from 'mongodb';
import { logger } from './logger.js';

const INITIAL_DELAY_MS = 500;
const MAX_DELAY_MS = 10_000;
// Keeps /api/status responsive while Mongo is down instead of waiting the driver's 30 s default.
const SERVER_SELECTION_TIMEOUT_MS = 2_000;

export interface MongoHandle {
  client: MongoClient;
  db: Db;
}

/**
 * Retries the initial connection with exponential backoff. Once connected, the driver
 * itself re-establishes connections after a restart (e.g. the one at the end of the
 * dataset init), so callers only see failed operations while Mongo is unreachable.
 */
export async function connectMongo(url: string, dbName: string): Promise<MongoHandle> {
  for (let attempt = 1; ; attempt++) {
    const client = new MongoClient(url, { serverSelectionTimeoutMS: SERVER_SELECTION_TIMEOUT_MS });
    try {
      await client.connect();
      const db = client.db(dbName);
      await db.command({ ping: 1 });
      logger.info({ attempt }, 'Connected to MongoDB');
      return { client, db };
    } catch (err) {
      await client.close().catch(() => undefined);
      const delay = Math.min(INITIAL_DELAY_MS * 2 ** (attempt - 1), MAX_DELAY_MS);
      logger.warn({ err, attempt, delay }, 'MongoDB not reachable, retrying');
      await sleep(delay);
    }
  }
}

export async function isMongoUp(db: Db): Promise<boolean> {
  try {
    await db.command({ ping: 1 });
    return true;
  } catch {
    return false;
  }
}

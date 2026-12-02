import { setTimeout as sleep } from 'node:timers/promises';
import { MongoClient, type Db } from 'mongodb';
import { logger } from './logger.js';

const INITIAL_DELAY_MS = 500;
const MAX_DELAY_MS = 10_000;

export interface MongoHandle {
  client: MongoClient;
  db: Db;
}

export async function connectMongo(url: string, dbName: string): Promise<MongoHandle> {
  for (let attempt = 1; ; attempt++) {
    const client = new MongoClient(url, { serverSelectionTimeoutMS: 2_000 });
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

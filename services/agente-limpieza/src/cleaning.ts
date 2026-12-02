import { setTimeout as sleep } from 'node:timers/promises';
import type { Db } from 'mongodb';
import { config } from './config.js';
import { logger } from './logger.js';

/**
 * Stub: only waits CLEANING_STUB_DELAY_S. The real cleaning (rules + LLM + audit log)
 * replaces this function; the state transitions around it stay in index.ts.
 */
export async function runCleaning(_db: Db): Promise<void> {
  logger.info({ delaySeconds: config.cleaningStubDelayS }, 'Running cleaning stub');
  await sleep(config.cleaningStubDelayS * 1000);
}

import { connect, type RecoveringChannelModel } from 'amqplib';
import { logger } from './logger.js';

export interface RabbitHandle {
  model: RecoveringChannelModel;
  isConnected: () => boolean;
}

/**
 * Uses amqplib's built-in recovery (exponential backoff with jitter, unlimited retries)
 * for both the initial connection and reconnections after the broker goes away.
 */
export async function connectRabbit(url: string): Promise<RabbitHandle> {
  let connected = false;
  const model = await connect(url, {
    recovery: { initialDelay: 500, maxDelay: 10_000, waitForConnect: false },
  });

  model.on('connect', () => {
    connected = true;
    logger.info('Connected to RabbitMQ');
  });
  model.on('disconnect', (err) => {
    connected = false;
    logger.warn({ err }, 'Disconnected from RabbitMQ, reconnecting');
  });
  model.on('reconnect-scheduled', ({ attempt, delay, error }) => {
    logger.warn({ err: error, attempt, delay }, 'RabbitMQ not reachable, retrying');
  });
  model.on('error', (err) => {
    logger.error({ err }, 'RabbitMQ connection error');
  });

  await model.waitForConnect();
  return { model, isConnected: () => connected };
}

import { randomUUID } from 'node:crypto';
import { connect, type ChannelModel, type ConfirmChannel, type RecoveringChannelModel } from 'amqplib';
import { logger } from './logger.js';
import { assertTopology, NEW_REVIEW, REVIEWS_EXCHANGE } from './topology.js';

const CONFIRM_TIMEOUT_MS = 5_000;

export interface NewReviewPayload {
  movie_id: string;
  user_id: string;
  rating: number;
  comment: string;
}

export interface RabbitHandle {
  model: RecoveringChannelModel;
  isConnected: () => boolean;
  /** Resolves with the message id once the broker confirmed it; rejects if it could not. */
  publishNewReview: (payload: NewReviewPayload) => Promise<string>;
}

export class BrokerUnavailableError extends Error {}

/**
 * Uses amqplib's built-in recovery (exponential backoff with jitter, unlimited retries)
 * for both the initial connection and reconnections after the broker goes away. `setup`
 * runs after every (re)connection: it declares the topology and opens the confirm channel.
 */
export async function connectRabbit(url: string): Promise<RabbitHandle> {
  let channel: ConfirmChannel | null = null;
  const model = await connect(url, {
    recovery: {
      initialDelay: 500,
      maxDelay: 10_000,
      waitForConnect: false,
      setup: async (connection: ChannelModel) => {
        const next = await connection.createConfirmChannel();
        await assertTopology(next);
        next.on('close', () => {
          if (channel === next) channel = null;
        });
        channel = next;
      },
    },
  });

  model.on('connect', () => logger.info('Connected to RabbitMQ'));
  model.on('disconnect', (err) => {
    channel = null;
    logger.warn({ err }, 'Disconnected from RabbitMQ, reconnecting');
  });
  model.on('reconnect-scheduled', ({ attempt, delay, error }) => {
    logger.warn({ err: error, attempt, delay }, 'RabbitMQ not reachable, retrying');
  });
  model.on('error', (err) => {
    logger.error({ err }, 'RabbitMQ connection error');
  });

  const publishNewReview = (payload: NewReviewPayload): Promise<string> => {
    const current = channel;
    if (!current) {
      return Promise.reject(new BrokerUnavailableError('No RabbitMQ channel'));
    }
    const id = randomUUID();
    const envelope = { id, type: NEW_REVIEW, version: 1, occurredAt: new Date().toISOString(), payload };
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new BrokerUnavailableError('RabbitMQ did not confirm the message')),
        CONFIRM_TIMEOUT_MS,
      );
      current.publish(
        REVIEWS_EXCHANGE,
        NEW_REVIEW,
        Buffer.from(JSON.stringify(envelope)),
        { persistent: true, contentType: 'application/json', messageId: id, type: NEW_REVIEW },
        (err) => {
          clearTimeout(timer);
          if (err) reject(new BrokerUnavailableError(`RabbitMQ rejected the message: ${String(err)}`));
          else resolve(id);
        },
      );
    });
  };

  await model.waitForConnect();
  return { model, isConnected: () => channel !== null, publishNewReview };
}

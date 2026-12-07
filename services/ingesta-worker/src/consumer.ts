import { setTimeout as sleep } from 'node:timers/promises';
import { connect, type Channel, type ChannelModel, type ConsumeMessage, type RecoveringChannelModel } from 'amqplib';
import type { Db } from 'mongodb';
import { logger } from './logger.js';
import { InvalidMessageError, parseNewReview } from './message.js';
import { persistReview } from './persist.js';
import { assertTopology, REVIEWS_QUEUE } from './topology.js';

const MONGO_RETRIES = 3;
const MONGO_RETRY_BASE_MS = 500;

export interface ConsumerHandle {
  model: RecoveringChannelModel;
  isConsuming: () => boolean;
}

/** Writes the review, retrying Mongo failures with backoff; rethrows the last error. */
async function persistWithRetries(db: Db, message: ConsumeMessage): Promise<void> {
  const review = parseNewReview(message.content);
  for (let attempt = 0; ; attempt++) {
    try {
      const outcome = await persistReview(db, review);
      logger.info(
        { messageId: review.id, movieId: review.movieId, userId: review.userId, outcome },
        'Review persisted',
      );
      return;
    } catch (err) {
      if (err instanceof InvalidMessageError || attempt === MONGO_RETRIES) throw err;
      const delay = MONGO_RETRY_BASE_MS * 2 ** attempt;
      logger.warn({ err, messageId: review.id, attempt: attempt + 1, delay }, 'Mongo write failed, retrying');
      await sleep(delay);
    }
  }
}

export async function handle(channel: Channel, db: Db, message: ConsumeMessage): Promise<void> {
  try {
    await persistWithRetries(db, message);
    channel.ack(message);
  } catch (err) {
    // No requeue: the queue's dead-letter exchange routes the message to ingesta.reviews.dlq.
    if (err instanceof InvalidMessageError) {
      logger.warn({ reason: err.message, messageId: message.properties.messageId }, 'Invalid message sent to the DLQ');
    } else {
      logger.error(
        { err, messageId: message.properties.messageId, retries: MONGO_RETRIES },
        'Mongo kept failing, message sent to the DLQ',
      );
    }
    channel.nack(message, false, false);
  }
}

/**
 * Consumes `ingesta.reviews` with manual ACK after the Mongo write. amqplib's recovery
 * reconnects with backoff; `setup` re-declares the topology and the consumer each time.
 */
export async function startConsumer(url: string, db: Db, prefetch: number): Promise<ConsumerHandle> {
  let consuming = false;
  const model = await connect(url, {
    recovery: {
      initialDelay: 500,
      maxDelay: 10_000,
      waitForConnect: false,
      setup: async (connection: ChannelModel) => {
        const channel = await connection.createChannel();
        await assertTopology(channel);
        await channel.prefetch(prefetch);
        channel.on('close', () => {
          consuming = false;
        });
        await channel.consume(REVIEWS_QUEUE, (message) => {
          if (message) void handle(channel, db, message);
        });
        consuming = true;
        logger.info({ queue: REVIEWS_QUEUE, prefetch }, 'Consuming reviews');
      },
    },
  });

  model.on('disconnect', (err) => {
    consuming = false;
    logger.warn({ err }, 'Disconnected from RabbitMQ, reconnecting');
  });
  model.on('reconnect-scheduled', ({ attempt, delay, error }) => {
    logger.warn({ err: error, attempt, delay }, 'RabbitMQ not reachable, retrying');
  });
  model.on('error', (err) => {
    logger.error({ err }, 'RabbitMQ connection error');
  });

  await model.waitForConnect();
  return { model, isConsuming: () => consuming };
}

import type { Channel } from 'amqplib';

// Review ingestion topology (docs/contratos.md). The ingesta-worker declares the same resources
// with the same arguments; declarations are idempotent, so either service can start first.
export const REVIEWS_EXCHANGE = 'flix.reviews';
export const REVIEWS_QUEUE = 'ingesta.reviews';
export const DEAD_LETTER_EXCHANGE = 'flix.dlx';
export const DEAD_LETTER_QUEUE = 'ingesta.reviews.dlq';
export const NEW_REVIEW = 'review.nueva';

export async function assertTopology(channel: Channel): Promise<void> {
  await channel.assertExchange(REVIEWS_EXCHANGE, 'direct', { durable: true });
  await channel.assertExchange(DEAD_LETTER_EXCHANGE, 'direct', { durable: true });
  await channel.assertQueue(REVIEWS_QUEUE, {
    durable: true,
    arguments: { 'x-dead-letter-exchange': DEAD_LETTER_EXCHANGE },
  });
  await channel.bindQueue(REVIEWS_QUEUE, REVIEWS_EXCHANGE, NEW_REVIEW);
  await channel.assertQueue(DEAD_LETTER_QUEUE, { durable: true });
  await channel.bindQueue(DEAD_LETTER_QUEUE, DEAD_LETTER_EXCHANGE, NEW_REVIEW);
}

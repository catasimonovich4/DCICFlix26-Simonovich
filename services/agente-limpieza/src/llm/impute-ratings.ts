import { readFile } from 'node:fs/promises';
import type { AnyBulkWriteOperation, Db, ObjectId } from 'mongodb';
import type { AuditLog } from '../audit.js';
import { bulkWriteInChunks } from '../bulk.js';
import { logger } from '../logger.js';
import { isValidRating } from '../rules/reviews/rating-out-of-range.js';
import type { ReviewDoc } from '../rules/types.js';
import { LlmUnavailableError, QuotaExhaustedError, type GeminiClient } from './gemini.js';

export type LlmStepStatus = 'terminado' | 'omitido' | 'fallido';

interface PendingReview {
  _id: ObjectId;
  comment: string;
}

interface Imputation {
  rating: number;
  justification: string;
}

const PROMPT_PATH = new URL('../../prompts/impute-rating.md', import.meta.url);

const RESPONSE_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      rating: { type: 'integer', minimum: 1, maximum: 5 },
      justification: { type: 'string' },
    },
    required: ['id', 'rating', 'justification'],
  },
};

/** Keeps only well-formed items whose id belongs to the batch. */
export function parseResponse(text: string, batch: PendingReview[]): Map<string, Imputation> {
  const ids = new Set(batch.map(({ _id }) => _id.toHexString()));
  const valid = new Map<string, Imputation>();
  let items: unknown;
  try {
    items = JSON.parse(text);
  } catch {
    return valid;
  }
  if (!Array.isArray(items)) return valid;
  for (const item of items) {
    if (typeof item !== 'object' || item === null) continue;
    const { id, rating, justification } = item as Record<string, unknown>;
    if (typeof id === 'string' && ids.has(id) && isValidRating(rating) && typeof justification === 'string' && justification.trim()) {
      valid.set(id, { rating, justification: justification.trim() });
    }
  }
  return valid;
}

/** One request for the batch, then one retry with the items that came back missing or invalid. */
export async function rateBatch(client: GeminiClient, prompt: string, batch: PendingReview[]): Promise<Map<string, Imputation>> {
  const results = new Map<string, Imputation>();
  let remaining = batch;
  for (let attempt = 1; attempt <= 2 && remaining.length > 0; attempt++) {
    const input = JSON.stringify(remaining.map(({ _id, comment }) => ({ id: _id.toHexString(), comment })));
    const parsed = parseResponse(await client.generateJson(prompt, input, RESPONSE_SCHEMA), remaining);
    for (const [id, imputation] of parsed) results.set(id, imputation);
    remaining = remaining.filter(({ _id }) => !results.has(_id.toHexString()));
  }
  return results;
}

/**
 * Infers the missing ratings from the review text. Each batch is persisted as soon as it is
 * rated, so a run that stops (quota, outage) keeps its progress and the next one resumes with
 * the reviews still pending.
 */
export async function imputeRatings(
  db: Db,
  audit: AuditLog,
  client: GeminiClient | null,
  batchSize: number,
  onProgress: (batchesDone: number, batches: number) => Promise<void>,
): Promise<{ status: LlmStepStatus; changes: number }> {
  const reviews = db.collection<ReviewDoc>('reviews');
  const pending = await reviews
    .find({ rating: null, comment: { $type: 'string' } }, { projection: { comment: 1 } })
    .toArray() as unknown as PendingReview[];
  const batches = Math.ceil(pending.length / batchSize);
  await onProgress(0, batches);

  if (!client) {
    logger.warn({ pending: pending.length }, 'LLM_API_KEY not set: skipping rating imputation');
    return { status: 'omitido', changes: 0 };
  }

  const prompt = await readFile(PROMPT_PATH, 'utf8');
  let changes = 0;
  for (let start = 0; start < pending.length; start += batchSize) {
    const batch = pending.slice(start, start + batchSize);
    let results: Map<string, Imputation>;
    try {
      results = await rateBatch(client, prompt, batch);
    } catch (err) {
      if (err instanceof QuotaExhaustedError || err instanceof LlmUnavailableError) {
        logger.error({ err, imputed: changes, pending: pending.length - start, requests: client.requests }, 'LLM unavailable, stopping rating imputation');
        return { status: 'fallido', changes };
      }
      throw err;
    }

    // A review retried after an earlier failed attempt keeps only its latest outcome in the audit.
    await db.collection('audit_log').deleteMany({
      rule: 'rating_imputation_failed',
      entityId: { $in: batch.map(({ _id }) => _id.toHexString()) },
    });
    const operations: AnyBulkWriteOperation<ReviewDoc>[] = [];
    for (const review of batch) {
      const imputation = results.get(review._id.toHexString());
      if (imputation) {
        operations.push({
          updateOne: {
            filter: { _id: review._id, rating: null },
            update: { $set: { rating: imputation.rating, rating_imputed: true } },
          },
        });
        audit.record('review', review._id, 'rating_imputed_llm', { rating: null, comment: review.comment }, { rating: imputation.rating }, imputation.justification);
      } else {
        audit.record('review', review._id, 'rating_imputation_failed', { rating: null, comment: review.comment }, null, 'El modelo no devolvió una nota válida.');
      }
    }
    await bulkWriteInChunks(reviews, operations);
    await audit.flush();
    changes += operations.length;
    await onProgress(start / batchSize + 1, batches);
    logger.info({ done: Math.min(start + batchSize, pending.length), total: pending.length, requests: client.requests }, 'Rating imputation progress');
  }
  logger.info({ imputed: changes, requests: client.requests }, 'Rating imputation finished');
  return { status: 'terminado', changes };
}

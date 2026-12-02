import type { FastifyBaseLogger } from 'fastify';

const REQUEST_TIMEOUT_MS = 2_000;

export type RecommenderResult =
  | { ok: true; status: number; body: unknown }
  | { ok: false };

export async function callRecommender(
  baseUrl: string,
  path: string,
  log: FastifyBaseLogger,
): Promise<RecommenderResult> {
  try {
    const response = await fetch(`${baseUrl}${path}`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    // 503 means the model is not loaded yet (e.g. right after a restart).
    if (response.status === 503) {
      return { ok: false };
    }
    return { ok: true, status: response.status, body: await response.json() };
  } catch (err) {
    log.warn({ err, path }, 'Recommender request failed');
    return { ok: false };
  }
}

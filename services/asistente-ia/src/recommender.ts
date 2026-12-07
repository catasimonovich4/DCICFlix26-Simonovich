import { logger } from './logger.js';

const REQUEST_TIMEOUT_MS = 2_000;

/** GETs a path of the recommender (docs/contratos.md); null if it is down or has no model yet (503). */
export type Recommender = (path: string) => Promise<{ status: number; body: unknown } | null>;

export function httpRecommender(baseUrl: string): Recommender {
  return async (path) => {
    try {
      const response = await fetch(`${baseUrl}${path}`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if (response.status === 503) return null;
      return { status: response.status, body: await response.json() };
    } catch (err) {
      logger.warn({ err, path }, 'Recommender request failed');
      return null;
    }
  };
}

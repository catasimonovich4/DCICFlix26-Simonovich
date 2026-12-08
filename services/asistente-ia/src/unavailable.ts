import { LlmUnavailableError, QuotaExhaustedError, RateLimitedError } from './gemini.js';
import { logger } from './logger.js';

export type UnavailableReason =
  | 'no_api_key'
  | 'quota_exhausted'
  | 'rate_limited'
  | 'llm_unavailable'
  | 'mongo_unavailable'
  | 'local_model_loading';

/** Why /translate or /chat cannot answer; the server turns it into a 503 with `reason`. */
export class UnavailableError extends Error {
  constructor(
    readonly reason: UnavailableReason,
    message: string,
  ) {
    super(message);
  }
}

/** The user-facing error for a failed LLM call, or null if `err` is not one. */
export function fromLlmError(err: unknown): UnavailableError | null {
  if (err instanceof QuotaExhaustedError) {
    logger.warn({ err }, 'LLM daily quota exhausted');
    return new UnavailableError('quota_exhausted', 'Se agotó el cupo diario del modelo de lenguaje.');
  }
  if (err instanceof RateLimitedError) {
    logger.warn({ err }, 'LLM per-minute limit reached');
    return new UnavailableError('rate_limited', 'Se alcanzó el límite por minuto del modelo de lenguaje.');
  }
  if (err instanceof LlmUnavailableError) {
    logger.warn({ err }, 'LLM unavailable');
    return new UnavailableError('llm_unavailable', 'El modelo de lenguaje no está disponible en este momento.');
  }
  return null;
}

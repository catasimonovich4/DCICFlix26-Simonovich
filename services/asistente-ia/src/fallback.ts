import { logger } from './logger.js';
import type { LocalModel } from './ollama.js';
import { UnavailableError, type UnavailableReason } from './unavailable.js';

export type Provider = 'gemini' | 'ollama';

// Gemini failures the local model can stand in for; without Mongo neither can answer.
const FALLBACK_REASONS: ReadonlySet<UnavailableReason> = new Set(['no_api_key', 'quota_exhausted', 'rate_limited', 'llm_unavailable']);

/**
 * The local model to answer with after Gemini failed with `failure`. Throws `failure` itself when
 * there is no fallback (LLM_FALLBACK=none, a failure it cannot cover, Ollama not answering or not
 * defined because its Compose profile is off) and `local_model_loading` while ollama-pull is still
 * downloading the model.
 */
export async function chooseFallback(failure: UnavailableError, local: LocalModel | null): Promise<LocalModel> {
  if (!local || !FALLBACK_REASONS.has(failure.reason)) throw failure;
  const status = await local.status();
  logger.info({ reason: failure.reason, model: local.model, status }, 'Gemini unavailable, checking the local model');
  if (status === 'ready') return local;
  if (status === 'loading') {
    throw new UnavailableError('local_model_loading', 'El modelo local se está descargando, probá en unos minutos.');
  }
  throw failure;
}

/**
 * Logs once at startup what the fallback can do. A missing `ollama` host is the default setup, so
 * it is only a warning; the status is checked again on every fallback, in case the profile is
 * turned on later.
 */
export async function reportFallback(local: LocalModel | null): Promise<void> {
  if (!local) return;
  const status = await local.status();
  if (status === 'absent') {
    logger.warn({ model: local.model }, 'Ollama does not resolve (Compose profile "ollama" off): no local fallback');
  } else {
    logger.info({ model: local.model, status }, 'Local fallback checked');
  }
}

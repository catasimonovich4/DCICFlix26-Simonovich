import { setTimeout as sleep } from 'node:timers/promises';
import { ApiError, GoogleGenAI } from '@google/genai';
import { logger } from '../logger.js';

const REQUEST_TIMEOUT_MS = 60_000;
const MAX_ATTEMPTS = 6;
const INITIAL_BACKOFF_MS = 5_000;
const MAX_BACKOFF_MS = 60_000;

/** The free tier's daily request quota is used up; it resets at midnight Pacific time. */
export class QuotaExhaustedError extends Error {}

/** The API keeps failing (bad key or model, outage); retrying later is the only option. */
export class LlmUnavailableError extends Error {}

// 429 bodies carry google.rpc.QuotaFailure (quotaId such as
// "GenerateRequestsPerDayPerProjectPerModel-FreeTier") and google.rpc.RetryInfo ("retryDelay": "31s").
function isDailyQuota(message: string): boolean {
  return /PerDay/i.test(message);
}

function retryDelayMs(message: string): number | null {
  const match = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(message);
  return match ? Math.ceil(Number(match[1]) * 1000) : null;
}

function backoffMs(attempt: number): number {
  return Math.min(INITIAL_BACKOFF_MS * 2 ** (attempt - 1), MAX_BACKOFF_MS);
}

/**
 * Gemini client for the free tier: one request at a time, at least `minIntervalMs` apart
 * (the model's requests-per-minute limit), honouring the retryDelay of 429 responses.
 */
export class GeminiClient {
  private readonly ai: GoogleGenAI;
  private nextRequestAt = 0;
  /** HTTP requests sent, retries included; reported in the step log. */
  requests = 0;

  constructor(
    apiKey: string,
    private readonly model: string,
    private readonly minIntervalMs: number,
  ) {
    this.ai = new GoogleGenAI({ apiKey, httpOptions: { timeout: REQUEST_TIMEOUT_MS } });
  }

  private async waitTurn(): Promise<void> {
    const wait = this.nextRequestAt - Date.now();
    if (wait > 0) await sleep(wait);
    this.nextRequestAt = Date.now() + this.minIntervalMs;
  }

  /** Returns the raw JSON text of the response, constrained by `schema`. */
  async generateJson(systemInstruction: string, input: string, schema: unknown): Promise<string> {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      await this.waitTurn();
      this.requests++;
      try {
        const response = await this.ai.models.generateContent({
          model: this.model,
          contents: input,
          config: {
            systemInstruction,
            responseMimeType: 'application/json',
            responseJsonSchema: schema,
            temperature: 0,
          },
        });
        return response.text ?? '';
      } catch (err) {
        let delay = backoffMs(attempt);
        if (err instanceof ApiError) {
          if (err.status === 429) {
            if (isDailyQuota(err.message)) throw new QuotaExhaustedError(err.message);
            delay = retryDelayMs(err.message) ?? delay;
          } else if (err.status < 500) {
            // 400/401/403/404: wrong key, model or request. Retrying will not help.
            throw new LlmUnavailableError(err.message);
          }
        }
        logger.warn({ err, attempt, delay }, 'LLM request failed, retrying');
        this.nextRequestAt = Math.max(this.nextRequestAt, Date.now() + delay);
      }
    }
    throw new LlmUnavailableError(`LLM request failed ${MAX_ATTEMPTS} times`);
  }
}

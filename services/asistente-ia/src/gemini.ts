import { setTimeout as sleep } from 'node:timers/promises';
import { ApiError, FinishReason, GoogleGenAI } from '@google/genai';
import { logger } from './logger.js';

const REQUEST_TIMEOUT_MS = 30_000;
// A long synopsis goes alone and a batch holds short texts only (see translate.ts): a few thousand
// tokens at most. The explicit cap keeps a long answer from being cut by a lower default.
const MAX_OUTPUT_TOKENS = 16_384;
const MAX_ATTEMPTS = 3;
const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 4_000;
// A user is waiting for the page: an attempt starts only if it can finish within this budget
// (queue, retries and waits included); otherwise we give up and the UI shows the original text.
// Kept below the gateway's timeout for this call.
const DEADLINE_MS = 50_000;

/** The free tier's daily request quota is used up; it resets at midnight Pacific time. */
export class QuotaExhaustedError extends Error {}

/** The API failed or did not answer in time (bad key or model, outage). */
export class LlmUnavailableError extends Error {}

/** The per-minute limit kept rejecting the request until the time budget ran out. */
export class RateLimitedError extends LlmUnavailableError {}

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

/** Raw JSON text of a response; `truncated` when the model hit the output token cap. */
export interface JsonResponse {
  text: string;
  truncated: boolean;
}

/**
 * Gemini client for the free tier, shared by every request of the service: one call at a time
 * (later ones queue), starts at least `minIntervalMs` apart, honouring the retryDelay of 429s.
 */
export class GeminiClient {
  private readonly ai: GoogleGenAI;
  private nextRequestAt = 0;
  private queue: Promise<unknown> = Promise.resolve();
  /** HTTP requests sent since start, retries included; logged with each call. */
  requests = 0;

  constructor(
    apiKey: string,
    private readonly model: string,
    private readonly minIntervalMs: number,
  ) {
    this.ai = new GoogleGenAI({ apiKey, httpOptions: { timeout: REQUEST_TIMEOUT_MS } });
  }

  /** Returns the raw JSON text of the response, constrained by `schema`. */
  generateJson(systemInstruction: string, input: string, schema: unknown, temperature = 0): Promise<JsonResponse> {
    const deadline = Date.now() + DEADLINE_MS;
    const run = this.queue.then(() => this.attempt(systemInstruction, input, schema, temperature, deadline));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async attempt(
    systemInstruction: string,
    input: string,
    schema: unknown,
    temperature: number,
    deadline: number,
  ): Promise<JsonResponse> {
    let rateLimited = false;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const wait = Math.max(0, this.nextRequestAt - Date.now());
      if (Date.now() + wait + REQUEST_TIMEOUT_MS > deadline) break;
      if (wait > 0) await sleep(wait);
      this.nextRequestAt = Date.now() + this.minIntervalMs;
      this.requests++;
      try {
        const response = await this.ai.models.generateContent({
          model: this.model,
          contents: input,
          config: {
            systemInstruction,
            responseMimeType: 'application/json',
            responseJsonSchema: schema,
            temperature,
            maxOutputTokens: MAX_OUTPUT_TOKENS,
          },
        });
        const finishReason = response.candidates?.[0]?.finishReason;
        logger.info({ requests: this.requests, finishReason }, 'LLM request completed');
        return { text: response.text ?? '', truncated: finishReason === FinishReason.MAX_TOKENS };
      } catch (err) {
        let delay = backoffMs(attempt);
        rateLimited = err instanceof ApiError && err.status === 429;
        if (err instanceof ApiError) {
          if (err.status === 429) {
            if (isDailyQuota(err.message)) throw new QuotaExhaustedError(err.message);
            delay = retryDelayMs(err.message) ?? delay;
          } else if (err.status < 500) {
            // 400/401/403/404: wrong key, model or request. Retrying will not help.
            throw new LlmUnavailableError(err.message);
          }
        }
        logger.warn({ err, attempt, delay, requests: this.requests }, 'LLM request failed');
        this.nextRequestAt = Math.max(this.nextRequestAt, Date.now() + delay);
      }
    }
    if (rateLimited) throw new RateLimitedError('LLM per-minute limit reached within the request budget');
    throw new LlmUnavailableError('LLM did not answer within the request budget');
  }
}

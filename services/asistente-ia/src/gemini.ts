import { setTimeout as sleep } from 'node:timers/promises';
import {
  ApiError,
  FinishReason,
  FunctionCallingConfigMode,
  GoogleGenAI,
  type Content,
  type FunctionCall,
  type FunctionDeclaration,
  type GenerateContentParameters,
  type GenerateContentResponse,
} from '@google/genai';
import { logger } from './logger.js';

const REQUEST_TIMEOUT_MS = 30_000;
// A long synopsis goes alone and a batch holds short texts only (see translate.ts): a few thousand
// tokens at most. The explicit cap keeps a long answer from being cut by a lower default.
const MAX_OUTPUT_TOKENS = 16_384;
// The chat is told to be concise; this only stops a runaway answer. It also covers the model's
// thinking tokens, which count against the cap.
const CHAT_MAX_OUTPUT_TOKENS = 8_192;
const MAX_ATTEMPTS = 3;
const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 4_000;
// A user is waiting for the page: an attempt starts only if it can finish within this budget
// (queue, retries and waits included); otherwise we give up and the UI shows the original text.
// Kept below the gateway's timeout for this call. A chat message shares one budget among its rounds.
export const DEADLINE_MS = 50_000;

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

/** One request of a conversation with tools (see chat.ts). */
export interface ToolRequest {
  systemInstruction: string;
  contents: Content[];
  tools: FunctionDeclaration[];
  /** false: the model must answer with text (the tool rounds are used up). */
  allowTools: boolean;
}

/** The model's turn: the content to send back as history, the tools it asked for and its text. */
export interface ModelTurn {
  content: Content | undefined;
  functionCalls: FunctionCall[];
  text: string;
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
  async generateJson(systemInstruction: string, input: string, schema: unknown, temperature = 0): Promise<JsonResponse> {
    const response = await this.enqueue(Date.now() + DEADLINE_MS, {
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
    return { text: response.text ?? '', truncated: response.candidates?.[0]?.finishReason === FinishReason.MAX_TOKENS };
  }

  /** One turn of a conversation that may ask for function calls; `deadline` is shared by the rounds. */
  async converse(request: ToolRequest, deadline: number): Promise<ModelTurn> {
    const response = await this.enqueue(deadline, {
      model: this.model,
      contents: request.contents,
      config: {
        systemInstruction: request.systemInstruction,
        tools: [{ functionDeclarations: request.tools }],
        toolConfig: {
          functionCallingConfig: { mode: request.allowTools ? FunctionCallingConfigMode.AUTO : FunctionCallingConfigMode.NONE },
        },
        maxOutputTokens: CHAT_MAX_OUTPUT_TOKENS,
      },
    });
    const content = response.candidates?.[0]?.content;
    const parts = content?.parts ?? [];
    return {
      content,
      functionCalls: parts.flatMap((part) => (part.functionCall ? [part.functionCall] : [])),
      // Read from the parts: response.text warns on the console when there are function calls.
      text: parts.map((part) => (part.text && !part.thought ? part.text : '')).join(''),
    };
  }

  private enqueue(deadline: number, params: GenerateContentParameters): Promise<GenerateContentResponse> {
    const run = this.queue.then(() => this.attempt(params, deadline));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async attempt(params: GenerateContentParameters, deadline: number): Promise<GenerateContentResponse> {
    let rateLimited = false;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const wait = Math.max(0, this.nextRequestAt - Date.now());
      if (Date.now() + wait + REQUEST_TIMEOUT_MS > deadline) break;
      if (wait > 0) await sleep(wait);
      this.nextRequestAt = Date.now() + this.minIntervalMs;
      this.requests++;
      try {
        const response = await this.ai.models.generateContent(params);
        const finishReason = response.candidates?.[0]?.finishReason;
        logger.info({ requests: this.requests, finishReason }, 'LLM request completed');
        return response;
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

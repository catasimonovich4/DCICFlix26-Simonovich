import { lookup } from 'node:dns/promises';
import { LlmUnavailableError } from './gemini.js';
import { logger } from './logger.js';

const STATUS_TIMEOUT_MS = 2_000;
// Keeps the model in memory between requests: loading it again costs a few seconds on CPU.
const KEEP_ALIVE = '30m';
// Room for the chat's context (catalog excerpts, history and the conversation).
const CONTEXT_TOKENS = 4_096;

/**
 * `ready`: the model is downloaded; `loading`: Ollama answers but ollama-pull has not finished;
 * `down`: no answer; `absent`: the host does not resolve, because the `ollama` Compose profile is off.
 */
export type LocalStatus = 'ready' | 'loading' | 'down' | 'absent';

// Docker's DNS takes ~5 s to say that a service name does not exist, longer than STATUS_TIMEOUT_MS:
// the host is resolved apart from the status request, and after the first time in the background.
const HOST_RECHECK_MS = 30_000;
const UNRESOLVED_HOST = new Set(['ENOTFOUND', 'EAI_AGAIN']);

export type LookupHost = (hostname: string) => Promise<unknown>;

export interface LocalMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface LocalRequest {
  messages: LocalMessage[];
  temperature: number;
  /** Cap on the generated tokens. */
  maxTokens: number;
  deadline: number;
}

/** The part of OllamaClient that translation and chat use; tests replace it. */
export interface LocalModel {
  readonly model: string;
  status(): Promise<LocalStatus>;
  generate(request: LocalRequest): Promise<string>;
}

// Ollama lists a model pulled without a tag as "<name>:latest".
const withTag = (name: string) => (name.includes(':') ? name : `${name}:latest`);

/**
 * Client of the local model served by Ollama (docker-compose.yml), the fallback when Gemini cannot
 * answer. Requests go one at a time: on CPU, parallel ones would only share the same cores.
 */
export class OllamaClient implements LocalModel {
  private queue: Promise<unknown> = Promise.resolve();
  private absent = false;
  private hostCheckedAt: number | null = null;
  private hostCheck: Promise<void> | null = null;

  constructor(
    private readonly baseUrl: string,
    readonly model: string,
    private readonly lookupHost: LookupHost = (hostname) => lookup(hostname),
  ) {}

  /**
   * The first call waits for the host to resolve (at startup, reportFallback); later ones use the
   * last answer and refresh it in the background, so turning the profile on later is noticed.
   */
  async status(): Promise<LocalStatus> {
    if (this.hostCheckedAt === null) await this.checkHost();
    else if (Date.now() - this.hostCheckedAt > HOST_RECHECK_MS) void this.checkHost();
    if (this.absent) return 'absent';
    try {
      const response = await fetch(`${this.baseUrl}/api/tags`, { signal: AbortSignal.timeout(STATUS_TIMEOUT_MS) });
      if (!response.ok) return 'down';
      const { models = [] } = (await response.json()) as { models?: { name: string }[] };
      return models.some(({ name }) => withTag(name) === withTag(this.model)) ? 'ready' : 'loading';
    } catch {
      return 'down';
    }
  }

  private checkHost(): Promise<void> {
    this.hostCheck ??= this.lookupHost(new URL(this.baseUrl).hostname)
      .then(
        () => {
          this.absent = false;
        },
        (err: unknown) => {
          this.absent = UNRESOLVED_HOST.has((err as { code?: string }).code ?? '');
        },
      )
      .finally(() => {
        this.hostCheckedAt = Date.now();
        this.hostCheck = null;
      });
    return this.hostCheck;
  }

  generate(request: LocalRequest): Promise<string> {
    const run = this.queue.then(() => this.chat(request));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async chat({ messages, temperature, maxTokens, deadline }: LocalRequest): Promise<string> {
    const budget = deadline - Date.now();
    if (budget <= 0) throw new LlmUnavailableError('No time left for the local model');
    const started = Date.now();
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: this.model,
          messages,
          stream: false,
          keep_alive: KEEP_ALIVE,
          options: { temperature, num_predict: maxTokens, num_ctx: CONTEXT_TOKENS },
        }),
        signal: AbortSignal.timeout(budget),
      });
    } catch (err) {
      throw new LlmUnavailableError(`Local model request failed: ${String(err)}`);
    }
    if (!response.ok) throw new LlmUnavailableError(`Local model answered ${response.status}: ${await response.text()}`);
    const body = (await response.json()) as { message?: { content?: string }; eval_count?: number; prompt_eval_count?: number };
    logger.info(
      { model: this.model, ms: Date.now() - started, promptTokens: body.prompt_eval_count, outputTokens: body.eval_count },
      'Local model request completed',
    );
    return body.message?.content?.trim() ?? '';
  }
}

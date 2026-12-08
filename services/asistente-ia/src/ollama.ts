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

const UNRESOLVED_HOST = new Set(['ENOTFOUND', 'EAI_AGAIN']);
const unresolvedHost = (err: unknown) =>
  err instanceof Error && UNRESOLVED_HOST.has((err.cause as { code?: string } | undefined)?.code ?? '');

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

  constructor(
    private readonly baseUrl: string,
    readonly model: string,
  ) {}

  async status(): Promise<LocalStatus> {
    try {
      const response = await fetch(`${this.baseUrl}/api/tags`, { signal: AbortSignal.timeout(STATUS_TIMEOUT_MS) });
      if (!response.ok) return 'down';
      const { models = [] } = (await response.json()) as { models?: { name: string }[] };
      return models.some(({ name }) => withTag(name) === withTag(this.model)) ? 'ready' : 'loading';
    } catch (err) {
      return unresolvedHost(err) ? 'absent' : 'down';
    }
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

import { chooseFallback, type Provider } from '../fallback.js';
import { DEADLINE_MS } from '../gemini.js';
import type { LocalModel } from '../ollama.js';
import { fromLlmError, UnavailableError } from '../unavailable.js';
import { chat, type ChatModel, type ChatReply, type ChatRequest } from './chat.js';
import { localChat } from './local-chat.js';
import type { ToolDeps } from './tools.js';

export interface AnswerDeps extends ToolDeps {
  /** Gemini; null without LLM_API_KEY. */
  model: ChatModel | null;
  /** Ollama; null with LLM_FALLBACK=none. */
  local: LocalModel | null;
}

export interface ChatEvents {
  onTool: (name: string) => void;
  /** Called once the local model takes over, before it starts gathering its context. */
  onProvider: (provider: Provider) => void;
}

/**
 * Answers with Gemini and its tools (chat.ts); if Gemini cannot (no key, quota, rate limit, outage),
 * with the local model (local-chat.ts) when fallback.ts allows it. Both share one time budget.
 */
export async function answerChat(deps: AnswerDeps, request: ChatRequest, events: ChatEvents): Promise<ChatReply> {
  const deadline = Date.now() + DEADLINE_MS;
  let failure: UnavailableError;
  if (deps.model) {
    try {
      return await chat({ ...deps, model: deps.model }, request, events.onTool, deadline);
    } catch (err) {
      if (!(err instanceof UnavailableError)) throw err;
      failure = err;
    }
  } else {
    failure = new UnavailableError('no_api_key', 'El asistente no está configurado (falta LLM_API_KEY).');
  }
  const local = await chooseFallback(failure, deps.local);
  events.onProvider('ollama');
  try {
    return await localChat({ ...deps, model: local }, request, events.onTool, deadline);
  } catch (err) {
    throw fromLlmError(err) ?? err;
  }
}

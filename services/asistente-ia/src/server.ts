import type { CatalogIndex } from 'catalog-search';
import Fastify, { type FastifyReply } from 'fastify';
import type { Db } from 'mongodb';
import type { ChatMovie } from './catalog.js';
import { answerChat, type ChatEvents } from './chat/answer.js';
import type { ChatModel, ChatReply, ChatRequest } from './chat/chat.js';
import { logger } from './logger.js';
import type { LocalModel } from './ollama.js';
import type { Recommender } from './recommender.js';
import { LANGUAGES, translate, type Lang, type SourceItem, type TranslationModel } from './translate.js';
import { UnavailableError } from './unavailable.js';

const MAX_ITEMS = 25;
// A fullplot rarely passes 4 000 characters; reviews are capped at 2 000 by the gateway.
const MAX_TEXT = 10_000;
// Same limits as the gateway's /api/chat, checked again here.
const MAX_TURNS = 10;
const MAX_MESSAGE = 1_000;

interface ServerDeps {
  getDb: () => Db | null;
  /** Gemini (the same client for both, null without LLM_API_KEY); fakes in the tests. */
  client: TranslationModel | null;
  chatModel: ChatModel | null;
  /** Ollama, the fallback; null with LLM_FALLBACK=none. */
  local: LocalModel | null;
  catalog: CatalogIndex<ChatMovie>;
  recommender: Recommender;
  model: string;
}

const translateBody = {
  type: 'object',
  required: ['lang', 'items'],
  additionalProperties: false,
  properties: {
    lang: { type: 'string', enum: Object.keys(LANGUAGES) },
    items: {
      type: 'array',
      minItems: 1,
      maxItems: MAX_ITEMS,
      items: {
        type: 'object',
        required: ['key', 'text'],
        additionalProperties: false,
        properties: {
          key: { type: 'string', minLength: 1, maxLength: 200 },
          text: { type: 'string', minLength: 1, maxLength: MAX_TEXT },
        },
      },
    },
  },
};

const chatBody = {
  type: 'object',
  required: ['messages'],
  additionalProperties: false,
  properties: {
    messages: {
      type: 'array',
      minItems: 1,
      maxItems: MAX_TURNS,
      items: {
        type: 'object',
        required: ['role', 'content'],
        additionalProperties: false,
        properties: {
          role: { type: 'string', enum: ['user', 'assistant'] },
          content: { type: 'string', minLength: 1, maxLength: MAX_MESSAGE },
        },
      },
    },
    userId: { type: 'string', pattern: '^usr_\\d{4}$' },
    movieId: { type: 'string', pattern: '^[0-9a-f]{24}$' },
  },
};

const unavailableBody = (error: string, err: UnavailableError) => ({ error, reason: err.reason, message: err.message });

/**
 * Streams the chat as NDJSON once there is something to say: a `tool` line as each tool starts,
 * a `provider` line if the local model takes over, then the `reply` line. A failure before the
 * first line is a plain 503 (like /translate); after it, the status is already sent, so it comes
 * as an `error` line.
 */
async function streamChat(reply: FastifyReply, run: (events: ChatEvents) => Promise<ChatReply>) {
  let streaming = false;
  const write = (line: object) => {
    if (!streaming) {
      reply.hijack();
      reply.raw.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store' });
      streaming = true;
    }
    reply.raw.write(`${JSON.stringify(line)}\n`);
  };
  try {
    const result = await run({
      onTool: (name) => write({ type: 'tool', name }),
      onProvider: (provider) => write({ type: 'provider', provider }),
    });
    write({ type: 'reply', ...result });
    reply.raw.end();
  } catch (err) {
    const failure =
      err instanceof UnavailableError ? err : new UnavailableError('llm_unavailable', 'El asistente no pudo responder.');
    if (!(err instanceof UnavailableError)) logger.error({ err }, 'Chat failed');
    if (!streaming) return reply.code(503).send(unavailableBody('chat_unavailable', failure));
    write({ type: 'error', ...unavailableBody('chat_unavailable', failure) });
    reply.raw.end();
  }
  return reply;
}

export function buildServer({ getDb, client, chatModel, local, catalog, recommender, model }: ServerDeps) {
  const app = Fastify({ loggerInstance: logger });

  // Polled by the Docker healthcheck: keep it out of the info-level request log.
  app.get('/health', { logLevel: 'warn' }, async () => ({ status: 'ok' }));

  app.post<{ Body: { lang: Lang; items: SourceItem[] } }>(
    '/translate',
    { schema: { body: translateBody } },
    async (request, reply) => {
      try {
        return { items: await translate({ db: getDb(), client, model, local }, request.body.lang, request.body.items) };
      } catch (err) {
        if (!(err instanceof UnavailableError)) throw err;
        return reply.code(503).send(unavailableBody('translation_unavailable', err));
      }
    },
  );

  app.post<{ Body: ChatRequest }>('/chat', { schema: { body: chatBody } }, async (request, reply) => {
    const db = getDb();
    if (!db) {
      const err = new UnavailableError('mongo_unavailable', 'El catálogo todavía no está disponible.');
      return reply.code(503).send(unavailableBody('chat_unavailable', err));
    }
    return streamChat(reply, (events) => answerChat({ db, catalog, recommender, model: chatModel, local }, request.body, events));
  });

  return app;
}

import Fastify from 'fastify';
import type { Db } from 'mongodb';
import type { GeminiClient } from './gemini.js';
import { logger } from './logger.js';
import { LANGUAGES, translate, TranslationUnavailableError, type Lang, type SourceItem } from './translate.js';

const MAX_ITEMS = 25;
// A fullplot rarely passes 4 000 characters; reviews are capped at 2 000 by the gateway.
const MAX_TEXT = 10_000;

interface ServerDeps {
  getDb: () => Db | null;
  client: GeminiClient | null;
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

export function buildServer({ getDb, client, model }: ServerDeps) {
  const app = Fastify({ loggerInstance: logger });

  // Polled by the Docker healthcheck: keep it out of the info-level request log.
  app.get('/health', { logLevel: 'warn' }, async () => ({ status: 'ok' }));

  app.post<{ Body: { lang: Lang; items: SourceItem[] } }>(
    '/translate',
    { schema: { body: translateBody } },
    async (request, reply) => {
      try {
        return { items: await translate(getDb(), client, model, request.body.lang, request.body.items) };
      } catch (err) {
        if (!(err instanceof TranslationUnavailableError)) throw err;
        return reply.code(503).send({ error: 'translation_unavailable', reason: err.reason, message: err.message });
      }
    },
  );

  return app;
}

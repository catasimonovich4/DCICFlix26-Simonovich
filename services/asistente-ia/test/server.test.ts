import { describe, expect, it } from 'vitest';
import type { ChatModel } from '../src/chat/chat.js';
import { QuotaExhaustedError, type ModelTurn } from '../src/gemini.js';
import { buildServer } from '../src/server.js';
import { ids, toolDeps } from './fixtures.js';

const answer = (text: string): ModelTurn => ({ content: { role: 'model', parts: [{ text }] }, functionCalls: [], text });
const search: ModelTurn = {
  content: { role: 'model', parts: [{ functionCall: { name: 'search_movies', args: { query: 'nolan' } } }] },
  functionCalls: [{ name: 'search_movies', args: { query: 'nolan' } }],
  text: '',
};

function server(chatModel: ChatModel | null, { mongo = true } = {}) {
  const deps = toolDeps();
  return buildServer({
    getDb: () => (mongo ? deps.db : null),
    client: null,
    chatModel,
    local: null,
    catalog: deps.catalog,
    recommender: deps.recommender,
    model: 'test-model',
  });
}

function modelOf(...turns: (ModelTurn | Error)[]): ChatModel {
  return {
    converse: async () => {
      const turn = turns.shift()!;
      if (turn instanceof Error) throw turn;
      return turn;
    },
  };
}

const post = (app: ReturnType<typeof server>, payload: object) => app.inject({ method: 'POST', url: '/chat', payload });
const lines = (body: string) => body.trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
const hello = { messages: [{ role: 'user', content: 'Hola' }] };

describe('POST /chat', () => {
  it('streams one line per tool and then the reply as NDJSON', async () => {
    const response = await post(server(modelOf(search, answer(`Mirá [[movie:${ids.inception}|Inception]].`))), hello);
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('application/x-ndjson');
    expect(lines(response.body)).toEqual([
      { type: 'tool', name: 'search_movies' },
      {
        type: 'reply',
        reply: `Mirá [[movie:${ids.inception}|Inception]].`,
        movies: [{ id: ids.inception, title: 'Inception', year: 2010, poster: 'https://img/Inception.jpg' }],
        toolsUsed: ['search_movies'],
        provider: 'gemini',
      },
    ]);
  });

  it('answers 503 with the reason when the model fails before anything was streamed', async () => {
    const response = await post(server(modelOf(new QuotaExhaustedError('PerDay'))), hello);
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ error: 'chat_unavailable', reason: 'quota_exhausted' });
  });

  it('ends the stream with an error line when the model fails after a tool', async () => {
    const response = await post(server(modelOf(search, new QuotaExhaustedError('PerDay'))), hello);
    expect(response.statusCode).toBe(200);
    expect(lines(response.body).at(-1)).toMatchObject({ type: 'error', error: 'chat_unavailable', reason: 'quota_exhausted' });
  });

  it('answers 503 no_api_key without a key and mongo_unavailable without Mongo', async () => {
    expect((await post(server(null), hello)).json()).toMatchObject({ reason: 'no_api_key' });
    const noMongo = await post(server(modelOf(answer('x')), { mongo: false }), hello);
    expect(noMongo.statusCode).toBe(503);
    expect(noMongo.json()).toMatchObject({ reason: 'mongo_unavailable' });
  });

  it.each([
    [{ messages: [] }],
    [{ messages: [{ role: 'user', content: 'x'.repeat(1_001) }] }],
    [{ messages: Array.from({ length: 11 }, () => ({ role: 'user', content: 'Hola' })) }],
    [{ messages: [{ role: 'system', content: 'Hola' }] }],
    [{ ...hello, userId: 'admin' }],
    [{ ...hello, movieId: 'not-an-id' }],
  ])('rejects %j with 400', async (payload) => {
    expect((await post(server(modelOf(answer('x'))), payload)).statusCode).toBe(400);
  });
});

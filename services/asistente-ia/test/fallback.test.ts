import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatModel } from '../src/chat/chat.js';
import { searchesFor } from '../src/chat/local-chat.js';
import { LlmUnavailableError, QuotaExhaustedError, RateLimitedError, type ModelTurn } from '../src/gemini.js';
import { OllamaClient, type LocalModel, type LocalRequest, type LocalStatus } from '../src/ollama.js';
import { buildServer } from '../src/server.js';
import type { TranslationModel } from '../src/translate.js';
import { ids, toolDeps } from './fixtures.js';

// Both clients are fakes: what is checked is which one answers and with what.

const SPANISH = 'Un ladrón que roba secretos de los sueños recibe una misión muy difícil y también peligrosa.';

/** Ollama with the model `status` and an answer per request; keeps every request. */
function fakeLocal(status: LocalStatus, answer = (_request: LocalRequest) => SPANISH) {
  const requests: LocalRequest[] = [];
  const local: LocalModel = {
    model: 'test-local',
    status: async () => status,
    generate: async (request) => {
      requests.push(request);
      return answer(request);
    },
  };
  return { local, requests };
}

/** Gemini translating every text into SPANISH, or failing with `error`. */
function fakeGemini(error?: Error): TranslationModel & { calls: number } {
  const gemini = {
    calls: 0,
    generateJson: async (_system: string, input: string) => {
      gemini.calls++;
      if (error) throw error;
      const { texts } = JSON.parse(input) as { texts: { id: string }[] };
      return { text: JSON.stringify(texts.map(({ id }) => ({ id, text: SPANISH }))), truncated: false };
    },
  };
  return gemini;
}

const failing = (error: Error): ChatModel => ({
  converse: async () => {
    throw error;
  },
});
const answering = (text: string): ChatModel => ({
  converse: async (): Promise<ModelTurn> => ({ content: { role: 'model', parts: [{ text }] }, functionCalls: [], text }),
});

function server({ gemini = null as TranslationModel | null, chatModel = null as ChatModel | null, local = null as LocalModel | null } = {}) {
  const deps = toolDeps();
  const app = buildServer({ getDb: () => deps.db, client: gemini, chatModel, local, catalog: deps.catalog, recommender: deps.recommender, model: 'gemini-test' });
  return { app, db: deps.db };
}

const lines = (body: string) => body.trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
const chatPost = (app: ReturnType<typeof server>['app'], content: string, extra: object = {}) =>
  app.inject({ method: 'POST', url: '/chat', payload: { messages: [{ role: 'user', content }], ...extra } });
const translatePost = (app: ReturnType<typeof server>['app'], items: { key: string; text: string }[]) =>
  app.inject({ method: 'POST', url: '/translate', payload: { lang: 'es', items } });

const review = { key: 'review:aaaaaaaaaaaaaaaaaaaaaaaa:comment', text: 'A thief who steals secrets from dreams gets a very hard mission.' };
const fullplot = { key: `movie:${ids.inception}:fullplot`, text: 'Full plot of Inception. '.repeat(200) };

const failures: [string, Error | null][] = [
  ['no_api_key', null],
  ['quota_exhausted', new QuotaExhaustedError('PerDay')],
  ['rate_limited', new RateLimitedError('per minute')],
  ['llm_unavailable', new LlmUnavailableError('503')],
];

describe('chat provider choice', () => {
  it.each(failures)('answers with the local model when Gemini fails with %s', async (_reason, error) => {
    const { local, requests } = fakeLocal('ready', () => `Mirá [[movie:${ids.inception}|Inception]], de Nolan.`);
    const { app } = server({ chatModel: error ? failing(error) : null, local });
    const response = await chatPost(app, 'Algo de Christopher Nolan');

    expect(response.statusCode).toBe(200);
    const events = lines(response.body);
    expect(events).toContainEqual({ type: 'provider', provider: 'ollama' });
    expect(events.at(-1)).toMatchObject({
      type: 'reply',
      provider: 'ollama',
      reply: `Mirá [[movie:${ids.inception}|Inception]], de Nolan.`,
      movies: [{ id: ids.inception, title: 'Inception' }],
    });
    // One request, with the catalog context gathered by search_movies.
    expect(requests).toHaveLength(1);
    expect(requests[0]!.messages.at(-1)!.content).toContain(`[[movie:${ids.interstellar}|Interstellar]]`);
  });

  it('uses Gemini and never asks the local model while Gemini answers', async () => {
    const { local, requests } = fakeLocal('ready');
    const response = await chatPost(server({ chatModel: answering('Hola, cinéfilo.'), local }).app, 'Hola');
    expect(lines(response.body)).toEqual([{ type: 'reply', reply: 'Hola, cinéfilo.', movies: [], toolsUsed: [], provider: 'gemini' }]);
    expect(requests).toHaveLength(0);
  });

  it('answers 503 local_model_loading while the model is being downloaded', async () => {
    const { local, requests } = fakeLocal('loading');
    const response = await chatPost(server({ chatModel: failing(new QuotaExhaustedError('PerDay')), local }).app, 'Hola');
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      error: 'chat_unavailable',
      reason: 'local_model_loading',
      message: 'El modelo local se está descargando, probá en unos minutos.',
    });
    expect(requests).toHaveLength(0);
  });

  it('keeps Gemini\'s reason when Ollama does not answer', async () => {
    const response = await chatPost(server({ chatModel: failing(new QuotaExhaustedError('PerDay')), local: fakeLocal('down').local }).app, 'Hola');
    expect(response.json()).toMatchObject({ reason: 'quota_exhausted' });
  });

  it.each(failures)('has no fallback with LLM_FALLBACK=none (%s)', async (reason, error) => {
    const response = await chatPost(server({ chatModel: error ? failing(error) : null, local: null }).app, 'Hola');
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ error: 'chat_unavailable', reason });
  });

  it.each(failures)('keeps Gemini\'s reason when the ollama profile is off (%s)', async (reason, error) => {
    const { local, requests } = fakeLocal('absent');
    const response = await chatPost(server({ chatModel: error ? failing(error) : null, local }).app, 'Hola');
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ error: 'chat_unavailable', reason });
    expect(requests).toHaveLength(0);
  });

  it('adds the open movie and the user\'s history to the local model\'s context', async () => {
    const { local, requests } = fakeLocal('ready', () => 'Te va a gustar.');
    await chatPost(server({ local }).app, '¿Me gustaría esta película?', { userId: 'usr_0003', movieId: ids.matrix });
    const context = requests[0]!.messages.at(-1)!.content;
    expect(context).toContain(`"esta película")\n\n- [[movie:${ids.matrix}|The Matrix]]`);
    expect(context).toContain(`usr_0003 (Benjamin Williams)`);
    expect(context).toContain(`[[movie:${ids.inception}|Inception]]: 5 de 5`);
  });
});

describe('translation provider choice', () => {
  it.each(failures)('translates with the local model when Gemini fails with %s', async (_reason, error) => {
    const { local, requests } = fakeLocal('ready');
    const { app } = server({ gemini: error ? fakeGemini(error) : null, local });
    const response = await translatePost(app, [review]);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ items: [{ key: review.key, text: SPANISH, cached: false, provider: 'ollama' }] });
    expect(requests[0]!.messages[1]!.content).toBe(review.text);
  });

  it('gives the local model the short plot instead of a long fullplot', async () => {
    const { local, requests } = fakeLocal('ready');
    const response = await translatePost(server({ local }).app, [fullplot]);
    expect(response.json()).toEqual({
      items: [{ key: fullplot.key, text: SPANISH, cached: false, provider: 'ollama', sourceKey: `movie:${ids.inception}:plot` }],
    });
    expect(requests.map((request) => request.messages[1]!.content)).toEqual(['Plot of Inception.']);
  });

  it('leaves out a local translation that is still in English', async () => {
    const { local } = fakeLocal('ready', (request) => request.messages[1]!.content);
    const response = await translatePost(server({ local }).app, [review]);
    expect(response.json()).toEqual({ items: [] });
  });

  it('serves the local model\'s cache while Gemini is down and replaces it once Gemini is back', async () => {
    const { local, requests } = fakeLocal('ready');
    const deps = toolDeps();
    const build = (gemini: TranslationModel | null) =>
      buildServer({ getDb: () => deps.db, client: gemini, chatModel: null, local, catalog: deps.catalog, recommender: deps.recommender, model: 'gemini-test' });

    await translatePost(build(null), [review]);
    const again = await translatePost(build(fakeGemini(new QuotaExhaustedError('PerDay'))), [review]);
    expect(again.json().items[0]).toMatchObject({ cached: true, provider: 'ollama' });
    expect(requests).toHaveLength(1);

    const gemini = fakeGemini();
    const back = await translatePost(build(gemini), [review]);
    expect(back.json().items[0]).toMatchObject({ cached: false, provider: 'gemini' });
    expect(gemini.calls).toBe(1);
    const cached = await translatePost(build(null), [review]);
    expect(cached.json().items[0]).toMatchObject({ cached: true, provider: 'gemini' });
  });

  it('answers 503 local_model_loading while the model is being downloaded', async () => {
    const response = await translatePost(server({ local: fakeLocal('loading').local }).app, [review]);
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ error: 'translation_unavailable', reason: 'local_model_loading' });
  });

  it.each(failures)('has no fallback with LLM_FALLBACK=none (%s)', async (reason, error) => {
    const response = await translatePost(server({ gemini: error ? fakeGemini(error) : null, local: null }).app, [review]);
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ error: 'translation_unavailable', reason });
  });

  it.each(failures)('keeps Gemini\'s reason when the ollama profile is off (%s)', async (reason, error) => {
    const { local, requests } = fakeLocal('absent');
    const response = await translatePost(server({ gemini: error ? fakeGemini(error) : null, local }).app, [review]);
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ error: 'translation_unavailable', reason });
    expect(requests).toHaveLength(0);
  });
});

describe('Ollama client status', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  // What dns.lookup throws for a Compose service that is not running.
  const unresolved = Object.assign(new Error('getaddrinfo ENOTFOUND ollama'), { code: 'ENOTFOUND' });
  const resolves = async () => ({ address: '172.19.0.9', family: 4 });
  const client = (lookupHost: (hostname: string) => Promise<unknown> = resolves) =>
    new OllamaClient('http://ollama:11434', 'qwen2.5:1.5b', lookupHost);
  /** Ollama's GET /api/tags listing `models`; counts the requests. */
  const tags = (models: { name: string }[]) => {
    const fetched = { count: 0 };
    vi.stubGlobal('fetch', async () => {
      fetched.count++;
      return Response.json({ models });
    });
    return fetched;
  };

  it('is absent, without asking Ollama, when the ollama host does not resolve (profile off)', async () => {
    const fetched = tags([]);
    const local = client(async () => {
      throw unresolved;
    });
    expect(await local.status()).toBe('absent');
    expect(await local.status()).toBe('absent');
    expect(fetched.count).toBe(0);
  });

  it('notices the profile turned on later, on a background check', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    tags([{ name: 'qwen2.5:1.5b' }]);
    let running = false;
    const local = client(async () => {
      if (!running) throw unresolved;
    });
    expect(await local.status()).toBe('absent');

    running = true;
    vi.advanceTimersByTime(31_000);
    expect(await local.status()).toBe('absent');
    expect(await local.status()).toBe('ready');
  });

  it('is down when ollama resolves but does not answer', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
    });
    expect(await client().status()).toBe('down');
  });

  it('is loading until the model is listed, and ready afterwards', async () => {
    const local = client();
    tags([]);
    expect(await local.status()).toBe('loading');
    tags([{ name: 'qwen2.5:1.5b' }]);
    expect(await local.status()).toBe('ready');
  });
});

describe('local chat context', () => {
  it('turns genres, decades, names and titles of the message into catalog searches', () => {
    expect(searchesFor('Recomendame una de terror de los años 80')).toEqual([
      { genre: 'Horror', year_from: 1980, year_to: 1989, limit: 6 },
      { query: 'terror', limit: 4 },
    ]);
    expect(searchesFor('Algo de Christopher Nolan parecido a "The Matrix"')).toEqual([
      { query: 'The Matrix', limit: 4 },
      { query: 'Christopher Nolan', limit: 4 },
    ]);
    expect(searchesFor('ciencia ficción de 1999')).toEqual([{ genre: 'Sci-Fi', year_from: 1999, year_to: 1999, limit: 6 }, { query: 'ciencia', limit: 4 }, { query: 'ficcion', limit: 4 }]);
  });
});

describe('local chat answer', () => {
  it('repairs a movie link with a missing bracket before validating it', async () => {
    const { local } = fakeLocal('ready', () => `Probá **[movie:${ids.matrix}|The Matrix]**.`);
    const response = await chatPost(server({ local }).app, 'Algo de acción');
    expect(lines(response.body).at(-1)).toMatchObject({
      reply: `Probá **[[movie:${ids.matrix}|The Matrix]]**.`,
      movies: [{ id: ids.matrix, title: 'The Matrix' }],
    });
  });
});

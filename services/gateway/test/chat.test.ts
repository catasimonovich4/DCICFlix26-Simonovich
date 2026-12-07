import Fastify from 'fastify';
import type { Db } from 'mongodb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chatRoutes } from '../src/chat.js';
import { RateLimiter } from '../src/rate-limit.js';

const MOVIE_ID = '573a13a3f29313caabd0e371';
const hello = { messages: [{ role: 'user', content: '  ¿Qué me recomendás?  ' }] };

function fakeDb(phase: string, movieExists = true): Db {
  return {
    collection: (name: string) => ({
      findOne: async () => {
        if (name === 'system_state') return { _id: 'global', phase };
        return movieExists ? { _id: MOVIE_ID } : null;
      },
    }),
  } as unknown as Db;
}

const ndjson = '{"type":"tool","name":"search_movies"}\n{"type":"reply","reply":"Hola","movies":[],"toolsUsed":["search_movies"]}\n';

/** Replaces fetch (the call to asistente-ia) with one that answers `response`. */
function assistant(response: Response = new Response(ndjson, { status: 200 })) {
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => response.clone());
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

async function app({ db = fakeDb('listo'), limiter = new RateLimiter(8, 60_000) } = {}) {
  const server = Fastify();
  await server.register(chatRoutes, { getDb: () => db, assistantUrl: 'http://asistente-ia:3100', limiter });
  return server;
}

const post = async (server: Awaited<ReturnType<typeof app>>, payload: object, ip = '10.0.0.1') =>
  server.inject({ method: 'POST', url: '/api/chat', payload, headers: { 'x-real-ip': ip } });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('POST /api/chat', () => {
  it('relays the NDJSON stream of asistente-ia with the messages trimmed', async () => {
    const fetchMock = assistant();
    const response = await post(await app(), { ...hello, userId: 'usr_0003', movieId: MOVIE_ID });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('application/x-ndjson');
    expect(response.headers['x-accel-buffering']).toBe('no');
    expect(response.body).toBe(ndjson);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('http://asistente-ia:3100/chat');
    expect(JSON.parse(init!.body as string)).toEqual({
      messages: [{ role: 'user', content: '¿Qué me recomendás?' }],
      userId: 'usr_0003',
      movieId: MOVIE_ID,
    });
  });

  it('answers 503 not_ready during the cold start without calling asistente-ia', async () => {
    const fetchMock = assistant();
    const response = await post(await app({ db: fakeDb('curando') }), hello);
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ error: 'not_ready', phase: 'curando' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [{ messages: [] }, 'entre 1 y 10 mensajes'],
    [{ messages: Array.from({ length: 11 }, () => ({ role: 'user', content: 'Hola' })) }, 'entre 1 y 10 mensajes'],
    [{ messages: [{ role: 'system', content: 'Hola' }] }, 'un rol'],
    [{ messages: [{ role: 'user', content: 'x'.repeat(1_001) }] }, 'entre 1 y 1000 caracteres'],
    [{ messages: [{ role: 'user', content: '   ' }] }, 'entre 1 y 1000 caracteres'],
    [{ messages: [{ role: 'user', content: 'Hola' }, { role: 'assistant', content: 'Hola' }] }, 'último mensaje'],
    [{ ...hello, userId: 'usr_2001' }, 'El usuario no existe'],
    [{ ...hello, movieId: 'nope' }, 'La película no existe'],
  ])('rejects %j with 400', async (payload, message) => {
    const fetchMock = assistant();
    const response = await post(await app(), payload);
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toBe('invalid_chat');
    expect(response.json().message).toContain(message);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects a well-formed id of a movie that does not exist', async () => {
    assistant();
    const response = await post(await app({ db: fakeDb('listo', false) }), { ...hello, movieId: MOVIE_ID });
    expect(response.statusCode).toBe(400);
  });

  it('limits each client to the configured messages per minute', async () => {
    assistant();
    const server = await app({ limiter: new RateLimiter(2, 60_000) });
    expect((await post(server, hello)).statusCode).toBe(200);
    expect((await post(server, hello)).statusCode).toBe(200);
    const limited = await post(server, hello);
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({ error: 'too_many_requests' });
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    // Another browser (another X-Real-IP) has its own budget.
    expect((await post(server, hello, '10.0.0.2')).statusCode).toBe(200);
  });

  it("does not count invalid messages against the client's limit", async () => {
    assistant();
    const server = await app({ limiter: new RateLimiter(1, 60_000) });
    expect((await post(server, { messages: [] })).statusCode).toBe(400);
    expect((await post(server, hello)).statusCode).toBe(200);
  });

  it("forwards asistente-ia's 503 with its reason and covers it being down", async () => {
    const reason = { error: 'chat_unavailable', reason: 'quota_exhausted', message: 'Se agotó el cupo diario del modelo de lenguaje.' };
    assistant(Response.json(reason, { status: 503 }));
    const forwarded = await post(await app(), hello);
    expect(forwarded.statusCode).toBe(503);
    expect(forwarded.json()).toEqual(reason);

    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('fetch failed'))));
    const down = await post(await app(), hello);
    expect(down.statusCode).toBe(503);
    expect(down.json()).toMatchObject({ error: 'chat_unavailable', reason: 'service_unavailable' });
  });
});

describe('RateLimiter', () => {
  it('frees a slot when the oldest event leaves the window', () => {
    let now = 0;
    const limiter = new RateLimiter(2, 60_000, () => now);
    expect(limiter.take('a').allowed).toBe(true);
    now = 30_000;
    expect(limiter.take('a').allowed).toBe(true);
    expect(limiter.take('a')).toEqual({ allowed: false, retryAfterSeconds: 30 });
    now = 60_000;
    expect(limiter.take('a').allowed).toBe(true);
  });
});

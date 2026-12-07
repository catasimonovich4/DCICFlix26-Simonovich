import { Readable } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
import type { FastifyPluginAsync } from 'fastify';
import { ObjectId, type Db } from 'mongodb';
import { isUserInUniverse } from './catalog.js';
import type { RateLimiter } from './rate-limit.js';
import { readSystemState, UNKNOWN_STATE } from './system-state.js';

const MAX_TURNS = 10;
const MAX_MESSAGE = 1_000;
// Above asistente-ia's budget for one chat message (50 s), below Nginx's 60 s proxy timeout.
const REQUEST_TIMEOUT_MS = 55_000;
const MOVIE_ID = /^[0-9a-f]{24}$/;

interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

interface ChatBody {
  messages?: unknown;
  userId?: unknown;
  movieId?: unknown;
}

interface ChatRoutesOptions {
  getDb: () => Db | null;
  assistantUrl: string;
  limiter: RateLimiter;
}

const isMessage = (value: unknown): value is ChatMessage => {
  if (typeof value !== 'object' || value === null) return false;
  const { role, content } = value as Record<string, unknown>;
  return (role === 'user' || role === 'assistant') && typeof content === 'string';
};

/** Returns the reason the payload is invalid (shown to the user), or null. Does not touch Mongo. */
function validateChat(body: ChatBody): string | null {
  const { messages, userId, movieId } = body;
  if (!Array.isArray(messages) || messages.length === 0 || messages.length > MAX_TURNS) {
    return `La conversación tiene que tener entre 1 y ${MAX_TURNS} mensajes.`;
  }
  if (!messages.every(isMessage)) return 'Cada mensaje tiene que tener un rol (user o assistant) y un texto.';
  if (messages.some(({ content }) => content.trim().length === 0 || content.trim().length > MAX_MESSAGE)) {
    return `Cada mensaje tiene que tener entre 1 y ${MAX_MESSAGE} caracteres.`;
  }
  if (messages.at(-1)!.role !== 'user') return 'El último mensaje tiene que ser del usuario.';
  if (userId !== undefined && (typeof userId !== 'string' || !isUserInUniverse(userId))) return 'El usuario no existe.';
  if (movieId !== undefined && (typeof movieId !== 'string' || !MOVIE_ID.test(movieId))) return 'La película no existe.';
  return null;
}

const unavailable = {
  error: 'chat_unavailable',
  reason: 'service_unavailable',
  message: 'El asistente no está disponible en este momento.',
};

/**
 * POST /api/chat: validates, limits each client and relays asistente-ia's NDJSON stream (one line
 * per tool it runs, then the reply). Only with the phase "listo", so the chat never competes for
 * the LLM quota with the cleaning.
 */
export const chatRoutes: FastifyPluginAsync<ChatRoutesOptions> = async (app, { getDb, assistantUrl, limiter }) => {
  app.post<{ Body: ChatBody }>('/api/chat', { schema: { body: { type: 'object' } } }, async (request, reply) => {
    const db = getDb();
    const { phase } = db ? await readSystemState(db).catch(() => UNKNOWN_STATE) : UNKNOWN_STATE;
    if (!db || phase !== 'listo') {
      return reply.code(503).send({
        error: 'not_ready',
        message: 'El asistente se habilita cuando termina la curación del catálogo.',
        phase,
      });
    }

    const invalid = validateChat(request.body);
    if (invalid) return reply.code(400).send({ error: 'invalid_chat', message: invalid });
    const { userId, movieId } = request.body as { userId?: string; movieId?: string };
    const messages = (request.body.messages as ChatMessage[]).map(({ role, content }) => ({ role, content: content.trim() }));
    if (movieId) {
      const movie = await db.collection('movies').findOne({ _id: new ObjectId(movieId) }, { projection: { _id: 1 } });
      if (!movie) return reply.code(400).send({ error: 'invalid_chat', message: 'La película no existe.' });
    }

    // Nginx sets X-Real-IP to the browser's address; the socket's is always Nginx's.
    const realIp = request.headers['x-real-ip'];
    const client = typeof realIp === 'string' && realIp ? realIp : request.ip;
    const quota = limiter.take(client);
    if (!quota.allowed) {
      return reply
        .code(429)
        .header('Retry-After', String(quota.retryAfterSeconds))
        .send({
          error: 'too_many_requests',
          message: `Enviaste muchos mensajes seguidos. Probá de nuevo en ${quota.retryAfterSeconds} s.`,
          retryAfter: quota.retryAfterSeconds,
        });
    }

    let response: Response;
    try {
      response = await fetch(`${assistantUrl}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages, ...(userId && { userId }), ...(movieId && { movieId }) }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      request.log.warn({ err }, 'asistente-ia request failed');
      return reply.code(503).send(unavailable);
    }
    if (response.ok && response.body) {
      // X-Accel-Buffering: Nginx passes each line on as it arrives instead of buffering the answer.
      return reply
        .header('Content-Type', 'application/x-ndjson; charset=utf-8')
        .header('Cache-Control', 'no-store')
        .header('X-Accel-Buffering', 'no')
        .send(Readable.fromWeb(response.body as ReadableStream<Uint8Array>));
    }
    const body: unknown = await response.json().catch(() => null);
    // asistente-ia's 503 carries the reason (no key, quota, LLM down); anything else unexpected is ours.
    if (response.status === 503 && body) return reply.code(503).send(body);
    request.log.warn({ status: response.status }, 'asistente-ia answered with an error');
    return reply.code(503).send(unavailable);
  });
};

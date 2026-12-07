import { readFile } from 'node:fs/promises';
import type { Content, FunctionResponse } from '@google/genai';
import { ObjectId, type Db } from 'mongodb';
import type { Provider } from '../fallback.js';
import type { ModelTurn, ToolRequest } from '../gemini.js';
import { logger } from '../logger.js';
import { fromLlmError, UnavailableError } from '../unavailable.js';
import { findMovies, runTool, toolDeclarations, type ChatContext, type ToolDeps } from './tools.js';

/** Requests that may answer with function calls; one more, without tools, if they run out. */
export const MAX_TOOL_ROUNDS = 3;
// A round asking for more than this is answered with an error for the rest of the calls.
const MAX_CALLS_PER_ROUND = 6;
const PROMPT_PATH = new URL('../../prompts/chat.md', import.meta.url);
const prompt = await readFile(PROMPT_PATH, 'utf8');

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface ChatRequest {
  messages: ChatMessage[];
  userId?: string;
  movieId?: string;
}

export interface MentionedMovie {
  id: string;
  title: string;
  year: number | null;
  poster: string | null;
}

export interface ChatReply {
  reply: string;
  movies: MentionedMovie[];
  toolsUsed: string[];
  provider: Provider;
}

/** The part of GeminiClient the chat uses; tests replace it. */
export interface ChatModel {
  converse(request: ToolRequest, deadline: number): Promise<ModelTurn>;
}

export interface ChatDeps extends ToolDeps {
  model: ChatModel;
}

const LINK = /\[\[movie:([^|\]]*)\|([^\]]*)\]\]/g;

/**
 * Checks every `[[movie:<id>|Título]]` against Mongo: a valid id stays (normalized to lowercase)
 * and its movie joins the list, in order of first mention; an unknown or malformed id becomes
 * the plain title.
 */
export async function resolveLinks(db: Db, text: string): Promise<{ reply: string; movies: MentionedMovie[] }> {
  const ids = [...text.matchAll(LINK)].map((match) => match[1]!.trim().toLowerCase());
  const found = await findMovies(db, ids);
  const movies: MentionedMovie[] = [];
  const reply = text.replace(LINK, (_match, rawId: string, label: string) => {
    const id = rawId.trim().toLowerCase();
    const movie = found.get(id);
    const title = label.trim() || movie?.title || '';
    if (!movie) return title;
    if (!movies.some((mentioned) => mentioned.id === id)) {
      movies.push({ id, title: movie.title ?? title, year: movie.year ?? null, poster: movie.poster ?? null });
    }
    return `[[movie:${id}|${title}]]`;
  });
  return { reply, movies };
}

/** The system instruction plus who and what the conversation is about. */
async function systemInstruction(db: Db, context: ChatContext): Promise<string> {
  const lines: string[] = [];
  if (context.userId) {
    const review = await db
      .collection<{ user_id: string; user_name?: string | null }>('reviews')
      .findOne({ user_id: context.userId, user_name: { $type: 'string' } }, { projection: { user_name: 1 } });
    const name = review?.user_name ? ` (${review.user_name})` : '';
    lines.push(`- Usuario de la conversación: ${context.userId}${name}. Podés consultar su historial y sus recomendaciones.`);
  } else {
    lines.push('- No hay un usuario elegido.');
  }
  if (context.movieId) {
    const movie = await db
      .collection<{ title?: string; year?: number | null }>('movies')
      .findOne({ _id: new ObjectId(context.movieId) }, { projection: { title: 1, year: 1 } });
    if (movie) {
      lines.push(
        `- El usuario está viendo la ficha de [[movie:${context.movieId}|${movie.title}]] (${movie.year ?? 'año desconocido'}): "esta película" se refiere a ella.`,
      );
    }
  }
  return `${prompt}\n## Contexto de esta conversación\n\n${lines.join('\n')}\n`;
}

async function converse(model: ChatModel, request: ToolRequest, deadline: number): Promise<ModelTurn> {
  try {
    return await model.converse(request, deadline);
  } catch (err) {
    throw fromLlmError(err) ?? err;
  }
}

/**
 * Answers the last user message. The model may ask for tools in up to MAX_TOOL_ROUNDS requests;
 * if it still wants more, one last request without tools makes it answer with what it has.
 * `onTool` is called with the name of each tool as it starts, for the UI's progress. Every request
 * must end by `deadline`.
 */
export async function chat(deps: ChatDeps, request: ChatRequest, onTool: (name: string) => void, deadline: number): Promise<ChatReply> {
  const context: ChatContext = { userId: request.userId ?? null, movieId: request.movieId ?? null };
  const [instruction, tools] = await Promise.all([systemInstruction(deps.db, context), toolDeclarations(deps.catalog)]);
  const contents: Content[] = request.messages.map(({ role, content }) => ({
    role: role === 'user' ? 'user' : 'model',
    parts: [{ text: content }],
  }));
  const toolsUsed: string[] = [];

  let requests = 0;
  let text = '';
  for (let round = 0; ; round++) {
    const allowTools = round < MAX_TOOL_ROUNDS;
    const turn = await converse(deps.model, { systemInstruction: instruction, contents, tools, allowTools }, deadline);
    requests++;
    if (!allowTools || turn.functionCalls.length === 0) {
      text = turn.text.trim();
      break;
    }
    // The model's own content goes back as is: Gemini needs its thought signatures.
    contents.push(turn.content ?? { role: 'model', parts: turn.functionCalls.map((functionCall) => ({ functionCall })) });
    const responses = await Promise.all(
      turn.functionCalls.map(async ({ id, name = '', args = {} }, index): Promise<FunctionResponse> => {
        if (index >= MAX_CALLS_PER_ROUND) {
          return { id, name, response: { error: `Como máximo ${MAX_CALLS_PER_ROUND} consultas por vez.` } };
        }
        onTool(name);
        if (!toolsUsed.includes(name)) toolsUsed.push(name);
        logger.info({ tool: name, args }, 'Chat tool called');
        return { id, name, response: await runTool(deps, name, args, context) };
      }),
    );
    contents.push({ role: 'user', parts: responses.map((functionResponse) => ({ functionResponse })) });
  }

  if (!text) throw new UnavailableError('llm_unavailable', 'El modelo no devolvió una respuesta. Probá reformular la pregunta.');
  const { reply, movies } = await resolveLinks(deps.db, text);
  logger.info({ provider: 'gemini', requests, toolsUsed, movies: movies.length, ...context }, 'Chat answered');
  return { reply, movies, toolsUsed, provider: 'gemini' };
}

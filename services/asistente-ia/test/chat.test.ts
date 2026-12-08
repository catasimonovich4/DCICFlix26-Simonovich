import type { FunctionCall } from '@google/genai';
import { describe, expect, it } from 'vitest';
import { chat, MAX_TOOL_ROUNDS, resolveLinks, type ChatModel, type ChatRequest } from '../src/chat/chat.js';
import { DEADLINE_MS, LlmUnavailableError, QuotaExhaustedError, RateLimitedError, type ModelTurn, type ToolRequest } from '../src/gemini.js';
import { UnavailableError } from '../src/unavailable.js';
import { ids, testDb, toolDeps } from './fixtures.js';

const calls = (...functionCalls: FunctionCall[]): ModelTurn => ({
  content: { role: 'model', parts: functionCalls.map((functionCall) => ({ functionCall })) },
  functionCalls,
  text: '',
});
const answer = (text: string): ModelTurn => ({ content: { role: 'model', parts: [{ text }] }, functionCalls: [], text });

/** Plays `turns` in order (an Error is thrown) and keeps a copy of every request. */
function scripted(...turns: (ModelTurn | Error)[]) {
  const requests: ToolRequest[] = [];
  const model: ChatModel = {
    converse: async (request) => {
      requests.push(structuredClone(request));
      const turn = turns.shift() ?? answer('fin');
      if (turn instanceof Error) throw turn;
      return turn;
    },
  };
  return { model, requests };
}

const ask = (content: string): ChatRequest => ({ messages: [{ role: 'user', content }] });

async function run(model: ChatModel, request = ask('Recomendame algo'), deps = toolDeps()) {
  const tools: string[] = [];
  const result = await chat({ ...deps, model }, request, (name) => tools.push(name), Date.now() + DEADLINE_MS);
  return { result, tools };
}

describe('chat loop', () => {
  it('runs the requested tools and sends their results back to the model', async () => {
    const { model, requests } = scripted(
      calls({ id: 'c1', name: 'search_movies', args: { genre: 'Sci-Fi', year_from: 1990, year_to: 1999 } }),
      answer(`Te recomiendo [[movie:${ids.monkeys}|Twelve Monkeys]], con un final que da vuelta todo.`),
    );
    const { result, tools } = await run(model);

    expect(tools).toEqual(['search_movies']);
    expect(requests).toHaveLength(2);
    expect(requests[0]!.allowTools).toBe(true);
    const response = requests[1]!.contents.at(-1)!.parts![0]!.functionResponse!;
    expect(response).toMatchObject({ id: 'c1', name: 'search_movies', response: { total: 2 } });
    expect(result).toEqual({
      reply: `Te recomiendo [[movie:${ids.monkeys}|Twelve Monkeys]], con un final que da vuelta todo.`,
      movies: [{ id: ids.monkeys, title: 'Twelve Monkeys', year: 1995, poster: 'https://img/Twelve Monkeys.jpg' }],
      toolsUsed: ['search_movies'],
      provider: 'gemini',
    });
  });

  it('runs the tools of one round together and lists each tool once', async () => {
    const { model } = scripted(
      calls({ name: 'get_movie', args: { id: ids.inception } }, { name: 'get_movie', args: { id: ids.interstellar } }),
      answer('Las dos son de Nolan.'),
    );
    const { result, tools } = await run(model);
    expect(tools).toEqual(['get_movie', 'get_movie']);
    expect(result.toolsUsed).toEqual(['get_movie']);
  });

  it(`stops after ${MAX_TOOL_ROUNDS} tool rounds and makes the model answer without tools`, async () => {
    const search = () => calls({ name: 'search_movies', args: { query: 'matrix' } });
    const { model, requests } = scripted(search(), search(), search(), answer('Con lo que encontré: The Matrix.'));
    const { result, tools } = await run(model);

    expect(requests.map(({ allowTools }) => allowTools)).toEqual([true, true, true, false]);
    expect(tools).toHaveLength(MAX_TOOL_ROUNDS);
    expect(result.reply).toBe('Con lo que encontré: The Matrix.');
  });

  it('answers the calls past the per-round cap with an error instead of running them', async () => {
    const many = Array.from({ length: 8 }, () => ({ name: 'get_person', args: { name: 'Nolan' } }));
    const { model, requests } = scripted(calls(...many), answer('Listo.'));
    const { tools } = await run(model);
    expect(tools).toHaveLength(6);
    const responses = requests[1]!.contents.at(-1)!.parts!.map((part) => part.functionResponse!.response);
    expect(responses.slice(6)).toEqual([{ error: 'Como máximo 6 consultas por vez.' }, { error: 'Como máximo 6 consultas por vez.' }]);
  });

  it('puts the user and the movie of the conversation in the system instruction', async () => {
    const { model, requests } = scripted(answer('Hola.'));
    await run(model, { ...ask('Hola'), userId: 'usr_0003', movieId: ids.spirited });
    const instruction = requests[0]!.systemInstruction;
    expect(instruction).toContain('usr_0003 (Benjamin Williams)');
    expect(instruction).toContain(`[[movie:${ids.spirited}|Spirited Away]] (2001)`);
  });

  it('sends the history with the model turns as "model"', async () => {
    const { model, requests } = scripted(answer('Sí.'));
    await run(model, {
      messages: [
        { role: 'user', content: 'Hola' },
        { role: 'assistant', content: '¡Hola! ¿Qué querés ver?' },
        { role: 'user', content: '¿Algo de Nolan?' },
      ],
    });
    expect(requests[0]!.contents.map(({ role }) => role)).toEqual(['user', 'model', 'user']);
  });
});

describe('chat errors', () => {
  it.each([
    [new QuotaExhaustedError('PerDay'), 'quota_exhausted'],
    [new RateLimitedError('per minute'), 'rate_limited'],
    [new LlmUnavailableError('down'), 'llm_unavailable'],
  ])('turns %s into the reason %s', async (error, reason) => {
    const { model } = scripted(calls({ name: 'search_movies', args: { query: 'heat' } }), error);
    await expect(run(model)).rejects.toMatchObject({ reason });
  });

  it('treats an empty answer as the model being unavailable', async () => {
    const { model } = scripted(answer('   '));
    await expect(run(model)).rejects.toBeInstanceOf(UnavailableError);
  });
});

describe('resolveLinks', () => {
  it('keeps catalog ids, turns unknown or malformed ones into plain text and lists each movie once', async () => {
    const text = [
      `[[movie:${ids.inception.toUpperCase()}|Inception]] y [[movie:${ids.interstellar}|Interstellar]]`,
      `[[movie:${'0'.repeat(24)}|Inventada]], [[movie:abc|Otra]] y otra vez [[movie:${ids.inception}|El origen]].`,
    ].join('\n');
    const { reply, movies } = await resolveLinks(testDb(), text);
    expect(reply).toBe(
      [
        `[[movie:${ids.inception}|Inception]] y [[movie:${ids.interstellar}|Interstellar]]`,
        `Inventada, Otra y otra vez [[movie:${ids.inception}|El origen]].`,
      ].join('\n'),
    );
    expect(movies.map(({ title }) => title)).toEqual(['Inception', 'Interstellar']);
  });

  it('leaves text without links untouched', async () => {
    expect(await resolveLinks(testDb(), 'Nada que validar.')).toEqual({ reply: 'Nada que validar.', movies: [] });
  });
});
